// krewbot-disclaim <program> [args…]: runs the program as responsible for itself, so it doesn't inherit what macOS
// lets KrewBot.app do (Accessibility, Automation, Screen Recording, Full Disk Access…). The server starts the engines
// and the commands allowed outside the sandbox through it (security review 2026-12-06): the agent's processes ask
// macOS as themselves, while KrewBot's own Mac tools keep running inside the app.
//
// It becomes the program in place (POSIX_SPAWN_SETEXEC): same process, same pipes, so the server's kill reaches it.
#include <errno.h>
#include <spawn.h>
#include <stdio.h>
#include <string.h>

extern char **environ;
// Private but stable since macOS 10.14 (used by LLDB, Chromium and others); in libSystem.
extern int responsibility_spawnattrs_setdisclaim(posix_spawnattr_t *attrs, int disclaim);

int main(int argc, char *argv[]) {
    if (argc < 2) {
        fprintf(stderr, "usage: krewbot-disclaim <program> [args…]\n");
        return 64;
    }
    posix_spawnattr_t attrs;
    int err = posix_spawnattr_init(&attrs);
    if (!err) err = posix_spawnattr_setflags(&attrs, POSIX_SPAWN_SETEXEC);
    if (!err) err = responsibility_spawnattrs_setdisclaim(&attrs, 1);
    if (!err) err = posix_spawn(NULL, argv[1], NULL, &attrs, &argv[1], environ);
    // Only reached when it failed: never run the program without disclaiming.
    fprintf(stderr, "krewbot-disclaim: %s: %s\n", argv[1], strerror(err));
    return err == ENOENT ? 127 : 126;
}
