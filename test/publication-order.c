// Linux test probe for test/publication-order.mjs. Record, in order, the
// calls which change or flush names and SQLite files below one collection.
// Every real call is still made. One selected call, made while a file
// transaction is active, can also kill this process or write through a
// descriptor of the note that was opened before the save.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define REAL(name) ((__typeof__(&name))real(#name))

static char root[PATH_MAX], active[PATH_MAX+32];
static char cut_when[8], cut_call[8], cut_path[256];
static unsigned int cut_number;
static int cut_anytime;
static atomic_uint matches;
static const char *outside;
static int trace = -1, note = -1;

static void broken(const char *what) {
    dprintf(2,"publication-order probe: %s\n",what);
    _exit(125);
}
static void *real(const char *name) {
    void *call = dlsym(RTLD_NEXT,name);
    if (!call) broken(name);
    return call;
}

__attribute__((constructor)) static void start(void) {
    const char *dir = getenv("MDBASE_ORDER_ROOT"), *file = getenv("MDBASE_ORDER_TRACE");
    const char *cut = getenv("MDBASE_ORDER_CUT"), *held = getenv("MDBASE_ORDER_NOTE");
    if (!dir || !file || !realpath(dir,root)) broken("missing root or trace");
    snprintf(active,sizeof active,"%s/.mdbase-blood-txn",root);
    trace = open(file,O_WRONLY|O_CREAT|O_APPEND|O_CLOEXEC,0600);
    if (trace < 0) broken("cannot open the trace");
    // WHEN CALL PATH-SUFFIX NUMBER, for example: after unlink -journal 1
    if (cut && *cut && sscanf(cut,"%7s %7s %255s %u",cut_when,cut_call,cut_path,&cut_number) != 4)
        broken("bad cut");
    // By default only calls made while the journal is active are counted.
    cut_anytime = getenv("MDBASE_ORDER_ANYTIME") != NULL;
    outside = getenv("MDBASE_ORDER_OUTSIDE");
    if (outside && *outside) {
        note = held ? open(held,O_WRONLY|O_CLOEXEC) : -1;
        if (note < 0) broken("cannot hold the note");
    }
}

// Return a path relative to the collection, or NULL for any other file.
static const char *inside(const char *path) {
    const size_t n = strlen(root);
    if (!n || strncmp(path,root,n)) return NULL;
    if (!path[n]) return ".";
    return path[n] == '/' ? path+n+1 : NULL;
}
static const char *open_file(int fd,char out[PATH_MAX]) {
    char link[64];
    snprintf(link,sizeof link,"/proc/self/fd/%d",fd);
    const ssize_t n = readlink(link,out,PATH_MAX-1);
    if (n < 0) return NULL;
    out[n] = 0;
    return inside(out);
}
static const char *named(int dir,const char *path,char out[PATH_MAX]) {
    char base[PATH_MAX];
    if (*path == '/') return inside(path);
    if (dir == AT_FDCWD) {
        if (!getcwd(base,sizeof base)) return NULL;
    } else {
        char link[64];
        snprintf(link,sizeof link,"/proc/self/fd/%d",dir);
        const ssize_t n = readlink(link,base,sizeof base-1);
        if (n < 0) return NULL;
        base[n] = 0;
    }
    if (snprintf(out,PATH_MAX,"%s/%s",base,path) >= PATH_MAX) broken("path too long");
    return inside(out);
}

static void act(void) {
    if (note < 0) {
        kill(getpid(),SIGKILL);
        _exit(124);
    }
    // Replace the last bytes. The size stays the same.
    struct stat info;
    const size_t n = strlen(outside);
    if (fstat(note,&info) || info.st_size < (off_t)n ||
        REAL(pwrite)(note,outside,n,info.st_size-(off_t)n) != (ssize_t)n) broken("outside write failed");
    if (dprintf(trace,"outside\t0\t.\n") < 0) broken("cannot write the trace");
}
static int cuts_here(const char *when,const char *call,const char *path) {
    if (!path || !cut_number || strcmp(when,cut_when) || strcmp(call,cut_call)) return 0;
    const size_t n = strlen(path), m = strlen(cut_path);
    if (n < m || strcmp(path+n-m,cut_path) || (!cut_anytime && access(active,F_OK))) return 0;
    return atomic_fetch_add(&matches,1)+1 == cut_number;
}
static void before(const char *call,const char *path) {
    const int saved = errno;
    if (cuts_here("before",call,path)) act();
    errno = saved;
}
static void after(const char *call,int rc,const char *from,const char *path) {
    const int saved = errno;
    if (path || from) {
        char line[2*PATH_MAX+64];
        const int n = snprintf(line,sizeof line,"%s\t%d\t%s\t%s\n",call,rc,path ? path : "",from ? from : "");
        if (n <= 0 || n >= (int)sizeof line || REAL(write)(trace,line,(size_t)n) != n) broken("cannot write the trace");
        if (!rc && cuts_here("after",call,path)) act();
    }
    errno = saved;
}

static int flushed(int fd,int (*call)(int)) {
    char buf[PATH_MAX];
    const char *path = open_file(fd,buf);
    before("sync",path);
    const int rc = call(fd);
    after("sync",rc,NULL,path);
    return rc;
}
int fsync(int fd) { return flushed(fd,REAL(fsync)); }
int fdatasync(int fd) { return flushed(fd,REAL(fdatasync)); }

// Only SQLite files matter here. Journal contents have their own tests.
static void wrote(int fd,ssize_t n) {
    char buf[PATH_MAX];
    if (n <= 0) return;
    const int saved = errno;
    const char *path = open_file(fd,buf);
    if (path && strstr(path,".sqlite") && !strstr(path,"-shm")) after("write",0,NULL,path);
    errno = saved;
}
ssize_t write(int fd,const void *data,size_t size) {
    const ssize_t n = REAL(write)(fd,data,size);
    wrote(fd,n);
    return n;
}
ssize_t pwrite(int fd,const void *data,size_t size,off_t at) {
    const ssize_t n = REAL(pwrite)(fd,data,size,at);
    wrote(fd,n);
    return n;
}
ssize_t pwrite64(int fd,const void *data,size_t size,off64_t at) {
    const ssize_t n = REAL(pwrite64)(fd,data,size,at);
    wrote(fd,n);
    return n;
}

#define ONE(call,dir,path,run) do { \
    char buf[PATH_MAX]; \
    const char *name = named(dir,path,buf); \
    before(call,name); \
    const int rc = run; \
    after(call,rc,NULL,name); \
    return rc; \
} while (0)
int unlink(const char *path) { ONE("unlink",AT_FDCWD,path,REAL(unlink)(path)); }
int remove(const char *path) { ONE("unlink",AT_FDCWD,path,REAL(remove)(path)); }
int unlinkat(int dir,const char *path,int flags) { ONE("unlink",dir,path,REAL(unlinkat)(dir,path,flags)); }

#define TWO(call,from_dir,from,to_dir,to,run) do { \
    char a[PATH_MAX], b[PATH_MAX]; \
    const char *source = named(from_dir,from,a), *dest = named(to_dir,to,b); \
    before(call,dest); \
    const int rc = run; \
    after(call,rc,source,dest); \
    return rc; \
} while (0)
int rename(const char *from,const char *to) {
    TWO("rename",AT_FDCWD,from,AT_FDCWD,to,REAL(rename)(from,to));
}
int renameat(int from_dir,const char *from,int to_dir,const char *to) {
    TWO("rename",from_dir,from,to_dir,to,REAL(renameat)(from_dir,from,to_dir,to));
}
int renameat2(int from_dir,const char *from,int to_dir,const char *to,unsigned int flags) {
    TWO("rename",from_dir,from,to_dir,to,REAL(renameat2)(from_dir,from,to_dir,to,flags));
}
int link(const char *from,const char *to) {
    TWO("link",AT_FDCWD,from,AT_FDCWD,to,REAL(link)(from,to));
}
int linkat(int from_dir,const char *from,int to_dir,const char *to,int flags) {
    TWO("link",from_dir,from,to_dir,to,REAL(linkat)(from_dir,from,to_dir,to,flags));
}
