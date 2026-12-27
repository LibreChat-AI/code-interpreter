#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <libgen.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <sched.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/ioctl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

/* Stable UAPI values missing from Debian 12's older build headers. */
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif
#ifndef __NR_fchmodat2
#define __NR_fchmodat2 452
#endif

#if defined(__x86_64__)
#define ARCH AUDIT_ARCH_X86_64
#define LOADER "/lib64/ld-linux-x86-64.so.2"
#elif defined(__aarch64__)
#define ARCH AUDIT_ARCH_AARCH64
#define LOADER "/lib/ld-linux-aarch64.so.1"
#else
#error Unsupported architecture
#endif

static void fail_at(int line) { fprintf(stderr, "ISOLATION_UNAVAILABLE:%d:%d\n", line, errno); exit(125); }
#define fail() fail_at(__LINE__)
static void limit(int resource, rlim_t value) {
    struct rlimit r = {value, value};
    if (setrlimit(resource, &r)) fail();
}
static unsigned long number(const char *text) {
    char *end;
    errno = 0;
    unsigned long value = strtoul(text, &end, 10);
    if (errno || end == text || *end || !value) fail();
    return value;
}
/* A job may need more memory than its container has. The kernel then ends this process first. */
static void prefer_oom(void) {
    int fd = open("/proc/self/oom_score_adj", O_WRONLY | O_CLOEXEC);
    if (fd < 0) return;
    if (write(fd, "1000", 4) != 4) fail();
    close(fd);
}
static int landlock_abi(void) {
    int abi = syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
    return abi < 0 ? 0 : abi;
}
static void allow(int rules, const char *path, __u64 access) {
    int fd = open(path, O_PATH | O_CLOEXEC);
    if (fd < 0) fail();
    struct landlock_path_beneath_attr rule = {.allowed_access = access, .parent_fd = fd};
    if (syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &rule, 0)) fail();
    close(fd);
}
#define DENY(nr) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, nr, 0, 1), BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)
static void restrict_syscalls(void) {
    struct sock_filter filter[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, ARCH, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
#ifdef __x86_64__
        BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
#endif
        DENY(__NR_socket), DENY(__NR_socketpair), DENY(__NR_connect),
        DENY(__NR_sendmsg), DENY(__NR_recvmsg), DENY(__NR_sendmmsg), DENY(__NR_recvmmsg),
        DENY(__NR_sendto), DENY(__NR_recvfrom), DENY(__NR_setsockopt), DENY(__NR_getsockopt),
        DENY(__NR_shutdown), DENY(__NR_getsockname), DENY(__NR_getpeername),
        DENY(__NR_bind), DENY(__NR_listen), DENY(__NR_accept), DENY(__NR_accept4),
        /* Threads, which Node needs, but no processes. */
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_clone, 0, 4),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, CLONE_THREAD, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        /* Its flags are out of reach here. libc falls back to clone. */
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_clone3, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS),
#ifdef __NR_fork
        DENY(__NR_fork), DENY(__NR_vfork),
#endif
        DENY(__NR_ptrace), DENY(__NR_process_vm_readv), DENY(__NR_process_vm_writev),
        DENY(__NR_kill), DENY(__NR_tkill), DENY(__NR_tgkill), DENY(__NR_pidfd_send_signal),
        DENY(__NR_rt_sigqueueinfo), DENY(__NR_rt_tgsigqueueinfo),
        /* Node marks opened files close-on-exec through FIOCLEX. */
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_ioctl, 0, 3),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[1])),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, FIOCLEX, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        /* Async descriptor ownership can cause kernel-delivered signals. */
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_fcntl, 0, 7),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[1])),
        DENY(F_SETOWN), DENY(F_SETOWN_EX), DENY(F_SETSIG),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        DENY(__NR_mq_open), DENY(__NR_mq_unlink), DENY(__NR_mq_timedsend),
        DENY(__NR_mq_timedreceive), DENY(__NR_mq_notify), DENY(__NR_mq_getsetattr),
        DENY(__NR_mount), DENY(__NR_umount2), DENY(__NR_pivot_root), DENY(__NR_chroot),
        DENY(__NR_unshare), DENY(__NR_setns), DENY(__NR_bpf), DENY(__NR_userfaultfd),
        DENY(__NR_io_uring_setup), DENY(__NR_perf_event_open),
        DENY(__NR_setpriority), DENY(__NR_sched_setparam), DENY(__NR_sched_setscheduler),
        DENY(__NR_sched_setaffinity), DENY(__NR_sched_setattr),
        DENY(__NR_pidfd_open), DENY(__NR_pidfd_getfd),
        DENY(__NR_keyctl), DENY(__NR_add_key), DENY(__NR_request_key),
        DENY(__NR_shmget), DENY(__NR_shmat), DENY(__NR_shmctl),
        DENY(__NR_semget), DENY(__NR_semop), DENY(__NR_semctl),
        DENY(__NR_msgget), DENY(__NR_msgsnd), DENY(__NR_msgrcv), DENY(__NR_msgctl),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_prlimit64, 0, 3),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        DENY(__NR_utimensat), DENY(__NR_ioprio_set),
        /* Landlock knows it from ABI 3. */
        DENY(__NR_truncate),
#ifdef __NR_utime
        DENY(__NR_utime), DENY(__NR_utimes), DENY(__NR_futimesat),
#endif
#ifdef __NR_fchmodat2
        DENY(__NR_fchmodat2),
#endif
        DENY(__NR_open_by_handle_at), DENY(__NR_name_to_handle_at),
        DENY(__NR_fchmod), DENY(__NR_fchmodat), DENY(__NR_fchown), DENY(__NR_fchownat),
#ifdef __NR_chmod
        DENY(__NR_chmod), DENY(__NR_chown), DENY(__NR_lchown),
#endif
        DENY(__NR_mknodat), DENY(__NR_setuid), DENY(__NR_setgid),
        DENY(__NR_setreuid), DENY(__NR_setregid), DENY(__NR_setresuid), DENY(__NR_setresgid),
        DENY(__NR_setgroups), DENY(__NR_setxattr), DENY(__NR_lsetxattr), DENY(__NR_fsetxattr),
        DENY(__NR_removexattr), DENY(__NR_lremovexattr), DENY(__NR_fremovexattr),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)
    };
    struct sock_fprog program = {.len = sizeof(filter) / sizeof(filter[0]), .filter = filter};
    if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program)) fail();
}
static void restrict_files(int abi, char **argv) {
    __u64 read = LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR;
    __u64 write = LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_MAKE_REG;
    if (abi >= 3) write |= LANDLOCK_ACCESS_FS_TRUNCATE;
    /* ABI 2 adds REFER, ABI 3 TRUNCATE. */
    struct landlock_ruleset_attr attr = {
        .handled_access_fs = (1ULL << (abi >= 3 ? 15 : abi == 2 ? 14 : 13)) - 1
    };
    int rules = syscall(SYS_landlock_create_ruleset, &attr, sizeof(attr), 0);
    if (rules < 0) fail();
    allow(rules, "/usr/lib", read);
    allow(rules, "/lib", read);
    if (access("/lib64", F_OK) == 0) allow(rules, "/lib64", read);
    allow(rules, argv[2], LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_EXECUTE);
    allow(rules, LOADER, LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_EXECUTE);
    char *program = strdup(argv[3]);
    if (!program) fail();
    /* <package>/dist/<program>. Node reads the package.json as well. */
    allow(rules, dirname(dirname(program)), read);
    free(program);
    allow(rules, argv[4], LANDLOCK_ACCESS_FS_READ_FILE);
    allow(rules, argv[5], LANDLOCK_ACCESS_FS_READ_FILE);
    allow(rules, argv[1], read | write);
    allow(rules, "/dev/null", LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE);
    allow(rules, "/dev/urandom", LANDLOCK_ACCESS_FS_READ_FILE);
    if (syscall(SYS_landlock_restrict_self, rules, 0)) fail();
    close(rules);
}

/* guard landlock: exits with the Landlock ABI of the kernel, 0 without.
 * guard <job> <node> <program> <seal> <check of the seal> <parent pid> <heap MB> <CPU seconds>:
 * runs one job. */
int main(int argc, char **argv) {
    if (geteuid() == 0) fail();
    if (argc == 2 && !strcmp(argv[1], "landlock")) {
        int abi = landlock_abi();
        return abi > 100 ? 100 : abi;
    }
    if (argc != 9) fail();
    /* Paths are supervisor-owned, never supplied in the HTTP protocol. */
    struct stat null;
    if (stat("/dev/null", &null)) fail();
    for (int fd = 0; fd < 3; fd++) {
        struct stat stream;
        if (fstat(fd, &stream) || !S_ISCHR(stream.st_mode) || stream.st_rdev != null.st_rdev) fail();
    }
    if (chdir(argv[1])) fail();
    if (prctl(PR_SET_PDEATHSIG, SIGKILL) || (unsigned long)getppid() != number(argv[6])) fail();
    rlim_t heap = number(argv[7]);
    if (heap > 65536) fail();
    /* Private memory. V8 maps more of it than it uses, so this is above what a job takes. */
    limit(RLIMIT_DATA, (heap + 1024) * 1024 * 1024);
    limit(RLIMIT_CPU, number(argv[8]));
    limit(RLIMIT_FSIZE, 64ULL * 1024 * 1024);
    limit(RLIMIT_NOFILE, 64);
    limit(RLIMIT_CORE, 0);
    prefer_oom();
    if (prctl(PR_SET_DUMPABLE, 0) || prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) fail();
    if (syscall(SYS_close_range, 3, ~0U, 0)) fail();
    int abi = landlock_abi();
    if (abi) restrict_files(abi, argv);
    restrict_syscalls();
    char option[48];
    snprintf(option, sizeof(option), "--max-old-space-size=%lu", (unsigned long)heap);
    if (clearenv() || setenv("LANG", "C.UTF-8", 1) || setenv("LD_PRELOAD", argv[4], 1) ||
        setenv("OPENSSL_CONF", "/dev/null", 1)) fail();
    execl(argv[2], argv[2], option, "--require", argv[5], argv[3], (char *)NULL);
    fail();
}
