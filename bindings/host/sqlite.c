// Narrow SQLite adapter for the optional native folder host. Keep SQL,
// schemas, transactions and all file decisions in Blood. No borrowed
// pointer or SQLite allocation crosses the call boundary.
#include <sqlite3.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <limits.h>

typedef struct {
    uint64_t key;
    sqlite3 *db;
    sqlite3_stmt *statement;
} Connection;

// A thread can own multiple folders. Closed, stale, cross-thread and
// invalid handles cannot address another thread's SQLite allocations.
enum { connection_limit = 32 };
static _Thread_local Connection local[connection_limit];
static _Atomic uint64_t ticket;
static Connection *get_connection(uint64_t key) {
    if (!key) return NULL;
    for (int i=0; i<connection_limit; ++i) if (local[i].key==key) return &local[i];
    return NULL;
}

static char *terminated(const uint8_t *text, size_t n) {
    if (n > INT_MAX || !n || !text || memchr(text,0,n)) return NULL;
    char *s = malloc(n+1);
    if (s) { memcpy(s,text,n); s[n] = 0; }
    return s;
}

int32_t mbdb_open(const uint8_t *name, size_t n, int32_t readonly, uint64_t *key) {
    *key = 0;
    Connection *c = NULL;
    for (int i=0; i<connection_limit; ++i) if (!local[i].key) { c=&local[i]; break; }
    if (!c) return SQLITE_FULL;
    char *path = terminated(name,n);
    if (!path) return SQLITE_MISUSE;
    // The caller pre-creates the regular file with mode 0600. Never allow
    // sqlite3_open to create or redirect a missing path.
    int flags = (readonly ? SQLITE_OPEN_READONLY : SQLITE_OPEN_READWRITE) |
                SQLITE_OPEN_NOFOLLOW | SQLITE_OPEN_PRIVATECACHE;
    int rc = sqlite3_open_v2(path,&c->db,flags,NULL);
    free(path);
    if (rc == SQLITE_OK) rc = sqlite3_db_config(c->db,SQLITE_DBCONFIG_DEFENSIVE,1,NULL);
    if (rc == SQLITE_OK) rc = sqlite3_db_config(c->db,SQLITE_DBCONFIG_TRUSTED_SCHEMA,0,NULL);
    if (rc == SQLITE_OK) rc = sqlite3_busy_timeout(c->db,5000);
    if (rc == SQLITE_OK) {
        sqlite3_limit(c->db, SQLITE_LIMIT_LENGTH, 134217728);
        sqlite3_limit(c->db, SQLITE_LIMIT_ATTACHED, 0);
        sqlite3_extended_result_codes(c->db,1);
        *key = c->key = 1+atomic_fetch_add(&ticket,1);
        if (c->key) return SQLITE_OK;
        rc = SQLITE_FULL;
    }
    sqlite3_close_v2(c->db);
    *c = (Connection){0};
    return rc;
}

static void clear(Connection *c) {
    sqlite3_finalize(c->statement);
    c->statement = NULL;
}
void mbdb_close(uint64_t key) {
    Connection *c = get_connection(key);
    if (!c) return;
    clear(c);
    sqlite3_close_v2(c->db);
    *c = (Connection){0};
}

int32_t mbdb_execute(uint64_t key, const uint8_t *sql, size_t n) {
    Connection *c = get_connection(key);
    if (!c) return SQLITE_MISUSE;
    clear(c);
    char *command = terminated(sql,n);
    if (!command) return SQLITE_MISUSE;
    int rc = sqlite3_exec(c->db,command,NULL,NULL,NULL);
    free(command);
    return rc;
}
int32_t mbdb_prepare(uint64_t key, const uint8_t *sql, size_t n) {
    Connection *c = get_connection(key);
    if (!c || !n || !sql || n>INT_MAX || memchr(sql,0,n)) return SQLITE_MISUSE;
    clear(c);
    const char *rest = NULL;
    int rc = sqlite3_prepare_v2(c->db,(const char *)sql,(int)n,&c->statement,&rest);
    if (rc==SQLITE_OK && (!c->statement || rest!=(const char *)sql+n)) {
        clear(c);
        return SQLITE_MISUSE;
    }
    return rc;
}
int32_t mbdb_reset(uint64_t key, uint64_t expected) {
    Connection *c = get_connection(key);
    if (!c || !c->statement || (uint64_t)sqlite3_bind_parameter_count(c->statement)!=expected) return SQLITE_MISUSE;
    int rc = sqlite3_reset(c->statement);
    return rc==SQLITE_OK ? sqlite3_clear_bindings(c->statement) : rc;
}
int32_t mbdb_bind(uint64_t key, int32_t i, int32_t kind, int64_t number, const uint8_t *p, size_t n) {
    Connection *c = get_connection(key);
    if (!c || !c->statement || (n && !p) || n > INT_MAX) return SQLITE_MISUSE;
    sqlite3_stmt *s = c->statement;
    if (!p) p=(const uint8_t *)"";
    switch(kind) {
        case SQLITE_INTEGER: return sqlite3_bind_int64(s,i,number);
        case SQLITE_TEXT: return sqlite3_bind_text(s,i,(const char *)p,(int)n,SQLITE_TRANSIENT);
        case SQLITE_BLOB: return sqlite3_bind_blob(s,i,p,(int)n,SQLITE_TRANSIENT);
        case SQLITE_NULL: return sqlite3_bind_null(s,i);
        default: return SQLITE_MISUSE;
    }
}
int32_t mbdb_step(uint64_t key) {
    Connection *c = get_connection(key);
    return c && c->statement ? sqlite3_step(c->statement) : SQLITE_MISUSE;
}
int64_t mbdb_changes(uint64_t key) {
    Connection *c = get_connection(key);
    return c ? sqlite3_changes64(c->db) : -1;
}
int32_t mbdb_columns(uint64_t key) {
    Connection *c = get_connection(key);
    return c && c->statement ? sqlite3_data_count(c->statement) : -1;
}
// Returns the exact byte length. An undersized output gets no data.
int64_t mbdb_read(uint64_t key, int32_t col, int32_t name, uint8_t *out, size_t cap, int32_t *type) {
    Connection *c = get_connection(key);
    if (!c || !c->statement || col<0 || col>=sqlite3_data_count(c->statement)) return -1;
    sqlite3_stmt *s = c->statement;
    const void *p;
    size_t n;
    if (name) {
        p = sqlite3_column_name(s,col);
        if (!p) return -1;
        *type = SQLITE_TEXT;
        n=strlen(p);
    } else {
        *type = sqlite3_column_type(s,col);
        if (*type==SQLITE_NULL) return 0;
        p = *type==SQLITE_BLOB ? sqlite3_column_blob(s,col) : (const void *)sqlite3_column_text(s,col);
        n=(size_t)sqlite3_column_bytes(s,col);
        if (!p && (n || *type!=SQLITE_BLOB || sqlite3_errcode(c->db)==SQLITE_NOMEM)) return -1;
    }
    if (n && cap>=n && out) memcpy(out,p,n);
    return (int64_t)n;
}
