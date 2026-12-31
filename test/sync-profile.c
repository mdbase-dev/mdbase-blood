// Linux test probe. Keep the actual synchronization call and its result.
// Only a file class, timestamps and result code leave the process.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#ifdef MDBASE_INJECT_SYNC
#include <signal.h>
#include <stdatomic.h>
static atomic_uint calls;
static unsigned int fail_call, stop_call;
#endif
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static int output = -1;
static int (*do_full)(int);
static int (*do_data)(int);

__attribute__((constructor)) static void prepare_trace(void) {
    do_full = dlsym(RTLD_NEXT, "fsync");
    do_data = dlsym(RTLD_NEXT, "fdatasync");
    const char *file = getenv("MDBASE_SYNC_TRACE");
    if (!file || !*file || !do_data || !do_full) _exit(125);
#ifdef MDBASE_INJECT_SYNC
    const char *fail = getenv("MDBASE_TEST_SYNC_EIO");
    const char *stop = getenv("MDBASE_TEST_SYNC_KILL");
    if (fail) fail_call = (unsigned int)strtoul(fail, NULL, 10);
    if (stop) stop_call = (unsigned int)strtoul(stop, NULL, 10);
#endif
    output = open(file, O_WRONLY|O_CREAT|O_APPEND|O_CLOEXEC|O_NOFOLLOW, 0600);
    if (output < 0) _exit(125);
}

static long long now_ns(void) {
    struct timespec t;
    if (clock_gettime(CLOCK_MONOTONIC, &t) != 0) _exit(125);
    return 1000000000LL * t.tv_sec + t.tv_nsec;
}

static int ends(const char *s, const char *tail) {
    size_t n = strlen(s), m = strlen(tail);
    return n >= m && !memcmp(s+n-m,tail,m);
}

static const char *file_class(int fd) {
    char name[64], dest[4096];
    struct stat st;
    snprintf(name, sizeof name, "/proc/self/fd/%d", fd);
    ssize_t n = readlink(name, dest, sizeof dest - 1);
    if (n < 0 || fstat(fd, &st)) return "unknown";
    dest[n]=0;
    if (S_ISDIR(st.st_mode)) {
        if (ends(dest,"/.mdbase-blood-txn")) return "journal-dir";
        if (ends(dest,"/.mdbase/blood")) return "sqlite-dir";
        if (ends(dest,"/notes")) return "root";
        return "dir";
    }
    if (ends(dest,"-journal")) return "rollback";
    if (ends(dest,"-wal")) return "wal";
    if (ends(dest,".sqlite") || ends(dest,".sqlite3") || ends(dest,".db")) return "database";
    if (ends(dest,"/manifest.json")) return "manifest";
    if (ends(dest,".new")) return "staged";
    return "file";
}

static int timed(int fd,int data) {
    const long long start = now_ns();
#ifdef MDBASE_INJECT_SYNC
    const unsigned int call = atomic_fetch_add(&calls,1)+1;
    const int rc = call == fail_call ? (errno = EIO, -1) : (data ? do_data(fd) : do_full(fd));
#else
    const int rc = data ? do_data(fd) : do_full(fd);
#endif
    const int saved = errno;
    const long long stop = now_ns();
    if (output >= 0) {
        char buf[160];
        const int n=snprintf(buf,sizeof buf,"%lld %lld %s %d %d\n",start,stop,file_class(fd),data,rc);
        if (n<=0 || n>=(int)sizeof buf || write(output,buf,n)!=n) _exit(125);
    }
#ifdef MDBASE_INJECT_SYNC
    if (call == stop_call) {
        kill(getpid(),SIGKILL);
        _exit(124);
    }
#endif
    errno=saved;
    return rc;
}

int fsync(int fd) { return timed(fd,0); }
int fdatasync(int fd) { return timed(fd,1); }
