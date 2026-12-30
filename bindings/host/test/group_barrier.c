// Hold distinct reads together. The parent gates on the root or journal.
// Every worker claims at most one ticket until the parent releases it.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

typedef ssize_t (*read_at)(int, void *, size_t, off_t);
static read_at original;
static pthread_once_t once = PTHREAD_ONCE_INIT;
static atomic_uint issued;
static unsigned workers, skip;
static const char *marker;
static int channel;

static void setup(void) {
    original = (read_at)dlsym(RTLD_NEXT, "pread");
    marker = getenv("MDBASE_BARRIER_MARKER");
    const char *fd = getenv("MDBASE_BARRIER_FD");
    const char *count = getenv("MDBASE_BARRIER_N");
    const char *before = getenv("MDBASE_BARRIER_SKIP");
    skip = before ? (unsigned)atoi(before) : 0;
    if (!original || !marker || !fd || !count) _exit(91);
    channel = atoi(fd);
    workers = (unsigned)atoi(count);
}

ssize_t pread(int fd, void *buffer, size_t n, off_t offset) {
    pthread_once(&once, setup);
    ssize_t got = original(fd, buffer, n, offset);
    int saved = errno;
    if (got == 11 && offset == 0 && memcmp(buffer, "probe:", 6) == 0 &&
        atomic_load(&issued) < skip + workers && access(marker, F_OK) == 0) {
        unsigned turn = atomic_fetch_add(&issued, 1);
        if (turn < skip || turn - skip >= workers) {
            errno = saved;
            return got;
        }
        char text[5] = {0}, reply;
        memcpy(text, (char *)buffer + 6, 4);
        uint32_t packet[2] = {(uint32_t)syscall(SYS_gettid), (uint32_t)atoi(text)};
        if (write(channel, packet, sizeof packet) != (ssize_t)sizeof packet ||
            read(channel, &reply, 1) != 1 || reply != 'X') _exit(92);
    }
    errno = saved;
    return got;
}
