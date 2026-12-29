// Exercise the actual generated C interface with a caller-owned destination.
#include "mdbase.h"
#include <assert.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static uint64_t command(uint64_t handle, const char *payload) {
    uint64_t size = mdbase_session_command(handle, (const uint8_t *)payload, strlen(payload));
    assert(blood_last_trap_code() == 0);
    return size;
}

static void check_reply(uint64_t handle, uint64_t size, const char *expected) {
    uint8_t tiny[2] = {42, 43};
    assert(size > sizeof(tiny) && size < 1024 * 1024);
    assert(mdbase_session_output(handle, NULL, 0) == size);
    assert(mdbase_session_output(handle, tiny, sizeof(tiny)) == size);
    assert(tiny[0] == 42 && tiny[1] == 43);
    assert(command(handle, "{\"action\":\"snapshot\"}") == 0);
    uint8_t *bytes = malloc(size + 1);
    assert(bytes);
    assert(mdbase_session_output(handle, bytes, size) == size);
    assert(blood_last_trap_code() == 0);
    bytes[size] = 0;
    assert(strstr((const char *)bytes, expected));
    free(bytes);
    assert(mdbase_session_output(handle, NULL, 0) == 0);
}

static void *other_thread(void *arg) {
    uint64_t owner = *(const uint64_t *)arg;
    assert(blood_thread_enter() == 0);
    assert(command(owner, "{}") == 0);
    assert(!mdbase_session_close(owner));
    uint64_t mine = mdbase_session_new();
    assert(mine);
    check_reply(mine, command(mine, "{\"action\":\"open\",\"files\":{}}"), "\"records\":0");
    assert(mdbase_session_close(mine));
    blood_thread_leave();
    return NULL;
}

int main(void) {
    assert(blood_thread_enter() == 0);
    const char *log = "{\"op\":\"check_path\",\"path\":\"x.md\"}\n";
    uint64_t size = mdbase_replay((const uint8_t *)log, strlen(log), NULL, 0);
    assert(size && size < 1024);
    uint8_t replay[1024];
    assert(mdbase_replay((const uint8_t *)log, strlen(log), replay, sizeof(replay)) == size);
    replay[size] = 0;
    assert(strstr((const char *)replay, "\"ok\""));
    assert(blood_last_trap_code() == 0);
    uint64_t session = mdbase_session_new();
    assert(session);
    const char *open = "{\"action\":\"open\",\"files\":{\"x.md\":\"Hello\"}}";
    check_reply(session, command(session, open), "\"records\":1");
    const uint8_t invalid_utf8[] = {0xff};
    assert(mdbase_session_command(session, invalid_utf8, sizeof(invalid_utf8)) == 0);
    assert(blood_last_trap_code() == 0);
    pthread_t worker;
    assert(pthread_create(&worker, NULL, other_thread, &session) == 0);
    assert(pthread_join(worker, NULL) == 0);
    const char *edit = "{\"action\":\"run\",\"operations\":[{\"op\":\"delete\",\"path\":\"x.md\"}]}";
    check_reply(session, command(session, edit), "\"version\":2");
    check_reply(session, command(session, "{\"action\":\"snapshot\"}"), "\"files\":{}");
    assert(mdbase_session_close(session));
    uint64_t replacement = mdbase_session_new();
    assert(replacement && replacement != session);
    assert(!mdbase_session_close(session));
    assert(command(session, open) == 0);
    assert(mdbase_session_close(replacement));
    blood_thread_leave();
    puts("C ABI passed replay, pinned sessions, short buffers, UTF-8 and stale handles");
    return 0;
}
