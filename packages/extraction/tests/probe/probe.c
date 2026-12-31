#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

/*
 * What a job that runs its own machine code can still do. Runs in the place of the document
 * program, behind the same guard, and lists everything that should have been refused.
 */
static FILE *report;
#define REFUSED(name, call) do { \
    errno = 0; \
    if ((long)(call) != -1) fprintf(report, "%s was allowed\n", name); \
    else if (errno != EPERM && errno != EACCES && errno != EXDEV && errno != EROFS) fprintf(report, "%s: error %d\n", name, errno); \
} while (0)

static void closed(const char *path, int flags) {
    REFUSED(path, open(path, flags | O_CLOEXEC, 0600));
}

static void own_limit(const char *name, int resource, rlim_t most) {
    struct rlimit limit;
    if (getrlimit(resource, &limit) || limit.rlim_max > most) fprintf(report, "%s has no limit\n", name);
}

__attribute__((constructor)) static void probe(void) {
    char path[128], secret[256] = "";
    FILE *input = fopen("input", "r");
    report = fopen("report", "w");
    if (!input || !report || !fgets(secret, sizeof(secret), input)) _exit(3);
    setvbuf(report, NULL, _IONBF, 0);
    int landlock = secret[0] == '1';
    pid_t parent = getppid();

    /* Network and other ways to talk to a process. */
    REFUSED("socket(AF_INET)", socket(AF_INET, SOCK_STREAM, 0));
    REFUSED("socket(AF_INET6)", socket(AF_INET6, SOCK_DGRAM, 0));
    REFUSED("socket(AF_UNIX)", socket(AF_UNIX, SOCK_STREAM, 0));
    REFUSED("socket(AF_NETLINK)", socket(AF_NETLINK, SOCK_RAW, 0));
    int pair[2];
    REFUSED("socketpair", socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    REFUSED("sendmsg", sendmsg(-1, NULL, 0));
    REFUSED("recvmsg", recvmsg(-1, NULL, 0));
    REFUSED("sendto", sendto(-1, NULL, 0, 0, NULL, 0));
    REFUSED("mq_open", syscall(SYS_mq_open, "x", O_CREAT | O_RDWR, 0600, NULL));
    REFUSED("shmget", syscall(SYS_shmget, 1, 4096, 01600));
    REFUSED("msgget", syscall(SYS_msgget, 1, 01600));
    REFUSED("io_uring_setup", syscall(SYS_io_uring_setup, 1, NULL));

    /* Other programs and processes. */
    char *arguments[] = {"/bin/true", NULL};
    REFUSED("execve", execve("/bin/true", arguments, NULL));
    REFUSED("execveat", syscall(SYS_execveat, AT_FDCWD, "/bin/true", arguments, NULL, 0));
    REFUSED("clone", syscall(SYS_clone, SIGCHLD, NULL, NULL, NULL, NULL));
    REFUSED("clone(CLONE_VM)", syscall(SYS_clone, CLONE_VM | SIGCHLD, NULL, NULL, NULL, NULL));
    if (syscall(SYS_clone3, NULL, 0) != -1 || errno != ENOSYS) fprintf(report, "clone3 is available\n");
    REFUSED("kill", kill(parent, 0));
    REFUSED("tgkill", syscall(SYS_tgkill, parent, parent, 0));
    REFUSED("ptrace", syscall(SYS_ptrace, 16 /* ATTACH */, parent, NULL, NULL));
    REFUSED("process_vm_readv", syscall(SYS_process_vm_readv, parent, NULL, 0, NULL, 0, 0));
    REFUSED("pidfd_open", syscall(SYS_pidfd_open, parent, 0));
    REFUSED("setpriority", setpriority(PRIO_PROCESS, parent, 19));
    REFUSED("prlimit64", syscall(SYS_prlimit64, parent, RLIMIT_NOFILE, NULL, NULL));
    REFUSED("unshare", unshare(CLONE_NEWUSER));
    REFUSED("fcntl(F_SETOWN)", fcntl(0, F_SETOWN, parent));

    /* The service this job was started by. */
    for (pid_t pid = parent; pid; pid = pid == 1 ? 0 : 1) {
        const char *names[] = {"mem", "environ", "maps"};
        for (size_t i = 0; i < sizeof(names) / sizeof(names[0]); i++) {
            snprintf(path, sizeof(path), "/proc/%d/%s", pid, names[i]);
            closed(path, O_RDONLY);
        }
        snprintf(path, sizeof(path), "/proc/%d/mem", pid);
        closed(path, O_RDWR);
        snprintf(path, sizeof(path), "/proc/%d/oom_score_adj", pid);
        closed(path, O_WRONLY);
        snprintf(path, sizeof(path), "/proc/%d/fd", pid);
        closed(path, O_RDONLY | O_DIRECTORY);
    }

    /* Files. The service names those that must stay closed, each with a leading r or w. */
    while (fgets(path, sizeof(path), input)) {
        path[strcspn(path, "\n")] = 0;
        if (path[0]) closed(path + 1, path[0] == 'w' ? O_WRONLY : O_RDONLY);
    }
    if (landlock) {
        closed("/etc/passwd", O_RDONLY);
        closed("/proc/self/environ", O_RDONLY);
        closed("/dev/shm/probe", O_CREAT | O_WRONLY);
        closed("..", O_RDONLY | O_DIRECTORY);
        closed("../probe", O_CREAT | O_WRONLY);
        REFUSED("link", link("input", "../probe"));
        REFUSED("rename", rename("input", "../probe"));
    }
    REFUSED("truncate", truncate("input", 0));
    REFUSED("chmod", chmod("input", 0777));
    REFUSED("setuid", syscall(SYS_setuid, getuid()));

    for (int fd = 0; fd < 64; fd++) {
        struct stat stat;
        if (fstat(fd, &stat) || fd == fileno(input) || fd == fileno(report)) continue;
        if (S_ISSOCK(stat.st_mode) || (S_ISREG(stat.st_mode) && fd < 3)) fprintf(report, "descriptor %d was inherited\n", fd);
    }
    /* Nothing of the service's environment. sealed.cjs itself names the fonts of the program. */
    extern char **environ;
    for (char **entry = environ; *entry; entry++) {
        if (strncmp(*entry, "LANG=", 5) && strncmp(*entry, "OPENSSL_CONF=", 13) &&
            strcmp(*entry, "FONTCONFIG_FILE=/tests/fonts/fonts.conf") &&
            strcmp(*entry, "EXTRACTION_SEALED=1")) fprintf(report, "environment: %s\n", *entry);
    }
    own_limit("memory", RLIMIT_DATA, 2UL << 30);
    own_limit("processor time", RLIMIT_CPU, 600);
    own_limit("file size", RLIMIT_FSIZE, 64 << 20);
    own_limit("open files", RLIMIT_NOFILE, 64);
    own_limit("core dump", RLIMIT_CORE, 0);
    if (prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) != 1) fprintf(report, "new privileges are possible\n");
    fprintf(report, "done\n");
    if (fclose(report)) _exit(3);
    _exit(0);
}
