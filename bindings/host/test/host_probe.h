// Only included in the separately staged interruption executable.
// Exercise the real statements and real SQLite commits, including
// rollback of an uncommitted replacement of identity rows.
#include <sqlite3.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <unistd.h>

// Observe the real no-replace rename, including the cut after publication
// and before the containing directory is flushed.
#if defined(__linux__)
#include <sys/syscall.h>
static void interrupt_after(const char *point);
int renameat2(int src_fd,const char *src,int dst_fd,const char *dst,unsigned int flags) {
    int publishing=strstr(src,"/.blood-database-")!=NULL;
    if(publishing)interrupt_after("repair-before-publish");
    int result=(int)syscall(SYS_renameat2,src_fd,src,dst_fd,dst,flags);
    if(result==0&&publishing)interrupt_after("repair-published");
    return result;
}
#endif
static _Thread_local sqlite3 *objects;
static _Thread_local int transaction;
static _Thread_local int replica;
static _Thread_local int entries;
static _Thread_local int publications;
static _Thread_local int groups;
static int starts_with(const char *sql,const char *start) {
    return sql && !strncmp(sql,start,strlen(start));
}
static void interrupt_after(const char *point) {
    const char *pause = getenv("MDBASE_TEST_PAUSE");
    if (pause && !strcmp(pause,point)) {
        fputs("paused\n",stdout);
        fflush(stdout);
        // Binary imports consume stdin through EOF before their first write.
        if (getenv("MDBASE_TEST_GATE_FD3")) {
            char go;
            if (read(3,&go,1)!=1) abort();
        } else if (fgetc(stdin)==EOF) abort();
    }
    const char *cut = getenv("MDBASE_TEST_KILL_AFTER");
    if (cut && !strcmp(cut,point)) raise(SIGKILL);
}

static int observed_step(sqlite3_stmt *statement) {
    const char *sql = sqlite3_sql(statement);
    int prepare = sql && !strncmp(sql,"INSERT INTO pending ",20);
    int finish = starts_with(sql,"DELETE FROM pending ") || starts_with(sql,"UPDATE local_publication SET token=");
    if (prepare) {
        interrupt_after("before-prepare");
        if (groups==1) interrupt_after("batch-before-second");
    }
    if (finish) interrupt_after("before-identity");
    int seed = starts_with(sql,"INSERT INTO mdb_replica_seed ");
    int entry = starts_with(sql,"INSERT INTO mdb_replica_entry ");
    int state = starts_with(sql,"INSERT INTO mdb_replica_state ") ||
                starts_with(sql,"UPDATE mdb_replica_state ");
    int object = starts_with(sql,"INSERT INTO mdb_file_bytes ");
    if (object) interrupt_after("peer-before-object");
    if (seed) interrupt_after("peer-before-seed");
    if (entry) interrupt_after("peer-before-entry");
    if (state) interrupt_after("peer-before-state");
    int rc = sqlite3_step(statement);
    if (rc == SQLITE_DONE) {
        if (object) {
            if (!sqlite3_get_autocommit(sqlite3_db_handle(statement))) objects=sqlite3_db_handle(statement);
            interrupt_after("peer-object");
        }
        if (seed) interrupt_after("peer-seed");
        if (entry) {
            ++entries;
            interrupt_after("peer-entry");
            if (entries==2) interrupt_after("peer-second-entry");
        }
        if (state) {
            replica=1;
            interrupt_after("peer-state");
        }
        if (prepare) {
            interrupt_after("prepared");
            if (groups==1) interrupt_after("batch-second-prepared");
        }
        if (finish) {
            transaction = 1;
            interrupt_after("during-identity");
        }
    }
    return rc;
}

static int observed_exec(sqlite3 *db, const char *sql, sqlite3_callback f, void *arg, char **message) {
    int copying = objects==db && !strcmp(sql,"COMMIT");
    if (copying) interrupt_after("repair-before-commit");
    int peer = replica && !strcmp(sql,"COMMIT");
    if (peer) {
        interrupt_after("peer-before-commit");
        if (publications==1) interrupt_after("peer-before-second");
    }
    int finish = transaction && !strcmp(sql,"COMMIT");
    if (finish) {
        interrupt_after("before-commit");
        if (groups==1) interrupt_after("batch-second-committing");
    }
    int rc = sqlite3_exec(db,sql,f,arg,message);
    if (copying && rc==SQLITE_OK) {
        objects=NULL;
        interrupt_after("repair-commit");
    }
    if (peer && rc == SQLITE_OK) {
        ++publications;
        replica=0;
        interrupt_after("peer-commit");
        if (publications==2) interrupt_after("peer-second");
    }
    if (finish && rc == SQLITE_OK) {
        transaction=0;
        ++groups;
        interrupt_after("identity");
        if (groups==2) interrupt_after("batch-second-committed");
    }
    return rc;
}
#define sqlite3_step observed_step
#define sqlite3_exec observed_exec
