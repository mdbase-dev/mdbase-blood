// Forward Vitest's fake Date to the child host only. Unmodified hosts,
// Node and deadlines always use the normal OS clock. Linux test build.
#define _GNU_SOURCE
#include <fcntl.h>
#include <errno.h>
#include <stdlib.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

int clock_gettime(clockid_t clock_id, struct timespec *out) {
    if (clock_id == CLOCK_REALTIME) {
        int saved = errno;
        const char *path = getenv("MDBASE_FIXTURE_DATE");
        int fd = path ? open(path, O_RDONLY | O_CLOEXEC) : -1;
        if (fd >= 0) {
            char text[32] = {0};
            ssize_t n = read(fd, text, sizeof(text) - 1);
            close(fd);
            char *end;
            long long ms = strtoll(text, &end, 10);
            if (n > 0 && end == text + n && ms > 0) {
                out->tv_sec = ms / 1000;
                out->tv_nsec = (ms % 1000) * 1000000;
                errno = saved;
                return 0;
            }
        }
        errno = saved;
    }
    return syscall(SYS_clock_gettime, clock_id, out);
}
