// A single process in test_host_read.py loads this library. Stop after
// pread has copied a specific file into Blood, before handing the bytes
// back to the production executable. The writer runs in the test process.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>

typedef ssize_t (*read_at)(int, void *, size_t, off_t);
ssize_t pread(int fd, void *buffer, size_t n, off_t offset) {
    static read_at original;
    static int done;
    if (!original) original = (read_at)dlsym(RTLD_NEXT, "pread");
    if (!original) _exit(93);
    ssize_t got = original(fd, buffer, n, offset);
    int saved = errno;
    if (!done && got >= 0 && offset == 0) {
        struct stat opened, named;
        const char *path = getenv("MDBASE_TEST_FILE");
        const char *channel = getenv("MDBASE_TEST_CHANNEL");
        if (path && channel && fstat(fd, &opened) == 0 && stat(path, &named) == 0 &&
            opened.st_ino == named.st_ino && opened.st_dev == named.st_dev) {
            int control = atoi(channel);
            char reply;
            if (write(control, "R", 1) != 1 || read(control, &reply, 1) != 1) _exit(94);
            done = reply == 'X';
        }
    }
    errno = saved;
    return got;
}
