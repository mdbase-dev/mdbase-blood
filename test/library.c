// Compile against the generated header, with no knowledge of an engine
// pointer or a connection layout. The caller supplies a fresh working dir.
#include "mdbase_local.h"

#include <assert.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static const char *startup = "{\"root\":\"site\",\"options\":{\"init\":{\"timezone\":\"UTC\"}}}";
static const char *snapshot = "{\"name\":\"get\",\"input\":{\"target\":\"A.md\"}}";
static const char *write_a = "{\"name\":\"apply\",\"input\":{\"ops\":[{\"op\":\"create\",\"path\":\"A.md\",\"body\":\"Original\\n\"}]}}";
static const char *rename_a = "{\"name\":\"apply\",\"input\":{\"ops\":[{\"op\":\"rename\",\"target\":\"A.md\",\"to\":\"B.md\"}]}}";

static uint64_t send(uint64_t id, const char *s) {
    uint64_t n=mdbase_local_command(id,(const uint8_t *)s,strlen(s));
    assert(!blood_last_trap_code());
    return n;
}
static void receive(uint64_t id, uint64_t n, const char *expected) {
    assert(n>3 && n<1024*1024);
    uint8_t tiny[3]={1,2,3};
    assert(mdbase_local_output(id,NULL,0)==n);
    assert(!blood_last_trap_code());
    assert(mdbase_local_output(id,tiny,sizeof tiny)==n);
    assert(!blood_last_trap_code());
    assert(tiny[0]==1 && tiny[1]==2 && tiny[2]==3);
    assert(send(id,write_a)==0);
    uint8_t *text=malloc(n+1);
    assert(text);
    assert(mdbase_local_output(id,text,n)==n);
    assert(!blood_last_trap_code());
    text[n]=0;
    if (!strstr((const char *)text,expected)) {
        fprintf(stderr,"Expected %s, received %s\n",expected,text);
        abort();
    }
    free(text);
    assert(mdbase_local_output(id,NULL,0)==0);
    assert(!blood_last_trap_code());
}
static uint64_t create(const char *s, const char *expected) {
    uint64_t id=mdbase_local_open((const uint8_t *)s,strlen(s));
    int trap=blood_last_trap_code();
    if (trap) fprintf(stderr,"Blood trap %d in open: %s\n",trap,blood_last_trap_msg());
    assert(!trap && id);
    receive(id,mdbase_local_output(id,NULL,0),expected);
    return id;
}
static void retire(uint64_t id) {
    assert(mdbase_local_close(id));
    assert(!blood_last_trap_code());
    assert(!mdbase_local_close(id));
    assert(!blood_last_trap_code());
    assert(!send(id,snapshot));
}
static void *contend(void *data) {
    uint64_t id=*(const uint64_t*)data;
    assert(!blood_thread_enter());
    assert(send(id,snapshot)==0);
    assert(!mdbase_local_output(id,NULL,0));
    assert(!mdbase_local_close(id));
    assert(!blood_last_trap_code());
    retire(create(startup,"already_hosted"));
    uint64_t other=create("{\"root\":\"other\",\"options\":{\"init\":{}}}","\"ok\"");
    receive(other,send(other,write_a),"Original");
    retire(other);
    blood_thread_leave();
    return NULL;
}
int main(void) {
    assert(!blood_thread_enter());
    retire(create("{","invalid_json"));
    retire(create("{\"root\":\"empty\"}","not_a_collection"));
    uint64_t id=create(startup,"\"ok\"");
    uint64_t memory=mdbase_session_new();
    assert(memory && id!=memory);
    assert(!send(memory,snapshot));
    assert(!mdbase_local_close(memory));
    assert(!mdbase_session_close(id));
    assert(mdbase_session_close(memory));
    assert(!access("site/.mdbase/host.json",F_OK));
    assert(access("site/A.md",F_OK));
    retire(create(startup,"already_hosted"));

    receive(id,send(id,write_a),"Original");
    receive(id,send(id,"\xff"),"invalid_json");
    pthread_t worker;
    assert(!pthread_create(&worker,NULL,contend,&id));
    assert(!pthread_join(worker,NULL));
    assert(send(id,rename_a));
    assert(send(id,write_a)==0);
    // Closing with an unread reply must still release the lock. The
    // first command has committed. The refused second call has not run.
    retire(id);
    assert(access("site/.mdbase/host.json",F_OK));
    assert(access("site/A.md",F_OK));
    assert(!access("site/B.md",F_OK));
    uint64_t again=create(startup,"\"ok\"");
    assert(again!=id);
    receive(again,send(again,snapshot),"B.md");
    retire(again);
    // A released SQLite slot and stale generations cannot overlap.
    for(unsigned i=0;i<66;i++)retire(create(startup,"\"ok\""));
    blood_thread_leave();
    puts("C folder ABI passed short copies, locks, two threads, stale handles, invalid frames, committed rename and reopen");
    return 0;
}
