// Linux-only fault injection for the disposable folder test. This library
// sits beside a COPY of the addon. Its dependency is the real engine.
#define _GNU_SOURCE
#include "mdbase.h"
#include <dlfcn.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

uint64_t mdbase_session_command(uint64_t id, const uint8_t *request, size_t length) {
    typedef uint64_t (*command)(uint64_t, const uint8_t *, size_t);
    command forward = (command)dlsym(RTLD_NEXT, "mdbase_session_command");
    if (!forward) abort();
    const char *stage = getenv("TEST_PLAN_STAGE");
    const char *fault = getenv("TEST_PLAN_FAULT");
    const char api[] = "\"source\":\"api\"";
    if (stage && fault && memmem(request, length, stage, strlen(stage)) &&
        (strstr(stage, "external") || memmem(request, length, api, sizeof(api) - 1))) {
        if (strcmp(fault, "kill") == 0) {
            kill(getpid(), SIGKILL);
            abort();
        }
        if (strcmp(fault, "refuse") == 0) return 0;
        // Complete a real call but report an invalid length. This exercises
        // the reply-copy failure path before the plan reaches the host.
        if (strcmp(fault, "reply") == 0) return 1 + forward(id, request, length);
        abort();
    }
    return forward(id, request, length);
}
