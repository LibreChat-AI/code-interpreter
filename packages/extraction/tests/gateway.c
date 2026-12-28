#define _GNU_SOURCE
#include <errno.h>
#include <stdio.h>
#include <sys/socket.h>
#include <sys/stat.h>

/* Runs behind the gateway, which the service itself runs behind. */
#define REFUSED(call) do { \
    errno = 0; \
    if ((call) != -1 || errno != EPERM) return fprintf(stderr, "%s was not refused\n", #call), 1; \
} while (0)

int main(void) {
    int pair[2];
    for (int fd = 0; fd < 3; fd++) {
        struct stat stat;
        if (fstat(fd, &stat) || S_ISSOCK(stat.st_mode)) return fprintf(stderr, "descriptor %d is a socket\n", fd), 1;
    }
    REFUSED(socket(AF_UNIX, SOCK_STREAM, 0));
    REFUSED(socket(AF_NETLINK, SOCK_RAW, 0));
    REFUSED(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    REFUSED(sendmsg(-1, NULL, 0));
    REFUSED(recvmsg(-1, NULL, 0));
    REFUSED(sendmmsg(-1, NULL, 0, 0));
    REFUSED(recvmmsg(-1, NULL, 0, 0, NULL));
    if (socket(AF_INET, SOCK_STREAM, 0) < 0) return fprintf(stderr, "no IP sockets\n"), 1;
    return 0;
}
