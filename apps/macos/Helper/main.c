// ccx-helper ("Undercut Helper.app"): the process macOS asks about when the daemon, or anything in a ccx terminal,
// reads a protected folder.
//
// macOS (TCC) keeps a privacy grant for the code identity of the *responsible* process: the one launchd started, or
// the one that started the others. The daemon's identity changes with every release (an ad-hoc signature is its hash),
// and once a restarted daemon is gone, everything its tmux server runs is left responsible for itself, so each program
// is asked about separately. This helper is installed once and not replaced by updates (setup.ts, HELPER version), so
// its identity, and what the user allowed it, stay.
//
//   ccx-helper run <command…>     launchd runs the daemon through this. Passes signals on; exits as the command does.
//   ccx-helper hold <command…>    Starts a tmux server (`tmux … new-session -P -F '#{pid}'`: prints its pid) as the
//                                 child of a helper process of its own, which lives as long as the server does.
//   ccx-helper check [<pid> [<file>]]  JSON: Full Disk Access, and whether <pid> (the tmux server) belongs to a helper.
//                                 <file> stands in for the one only Full Disk Access can read (tests).
//   ccx-helper version
//
// Raise HELPER_VERSION only when an installed helper must be replaced: the user then has to allow it again.
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <mach-o/dyld.h>
#include <pwd.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/event.h>
#include <sys/wait.h>
#include <unistd.h>

#define HELPER_VERSION 1
#define FAILED 125  // the helper itself failed; the caller runs the command without it

extern char **environ;

static char self_path[PROC_PIDPATHINFO_MAXSIZE];

static int fail(const char *what, int err) {
  fprintf(stderr, "ccx-helper: %s: %s\n", what, strerror(err));
  return FAILED;
}

static int exit_code(int status) { return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status); }

static int wait_for(pid_t pid) {
  int status;
  while (waitpid(pid, &status, 0) < 0)
    if (errno != EINTR) return FAILED;
  return exit_code(status);
}

// Children get only the descriptors named here, no blocked signals and default handlers.
static void prepare(posix_spawnattr_t *attr, posix_spawn_file_actions_t *files, short extra) {
  sigset_t none, all;
  sigemptyset(&none);
  sigfillset(&all);
  posix_spawnattr_init(attr);
  posix_spawnattr_setsigmask(attr, &none);
  posix_spawnattr_setsigdefault(attr, &all);
  posix_spawnattr_setflags(attr, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_CLOEXEC_DEFAULT | extra);
  posix_spawn_file_actions_init(files);
}

static void ignore(int sig) { (void)sig; }

static int run(char **command) {
  // The daemon reads fd 3 until it ends: also when this process is killed outright, so no daemon is left behind.
  int alive[2];
  if (pipe(alive) != 0) return fail("pipe", errno);
  setenv("CCX_HELPER", self_path, 1);
  setenv("CCX_HELPER_FD", "3", 1);

  sigset_t signals;
  sigemptyset(&signals);
  sigaddset(&signals, SIGTERM);
  sigaddset(&signals, SIGINT);
  sigaddset(&signals, SIGHUP);
  sigaddset(&signals, SIGCHLD);
  // Without a handler, SIGCHLD is dropped instead of kept for sigwait.
  signal(SIGCHLD, ignore);
  sigprocmask(SIG_BLOCK, &signals, NULL);

  posix_spawnattr_t attr;
  posix_spawn_file_actions_t files;
  prepare(&attr, &files, 0);
  for (int fd = 0; fd < 3; fd++) posix_spawn_file_actions_addinherit_np(&files, fd);
  posix_spawn_file_actions_adddup2(&files, alive[0], 3);
  pid_t child;
  int err = posix_spawn(&child, command[0], &files, &attr, command, environ);
  if (err != 0) return fail(command[0], err);
  // The write end stays open here only.
  if (alive[0] != 3) close(alive[0]);
  for (;;) {
    int sig = 0;
    if (sigwait(&signals, &sig) != 0) continue;
    if (sig != SIGCHLD) {
      kill(child, sig);
      continue;
    }
    int status;
    if (waitpid(child, &status, WNOHANG) == child) return exit_code(status);
  }
}

static int hold(char **command, int count) {
  int result[2];
  if (pipe(result) != 0) return fail("pipe", errno);
  char **args = calloc((size_t)count + 3, sizeof *args);
  if (!args) return fail("calloc", errno);
  args[0] = self_path;
  args[1] = "serve";
  memcpy(args + 2, command, (size_t)count * sizeof *args);

  posix_spawnattr_t attr;
  posix_spawn_file_actions_t files;
  prepare(&attr, &files, POSIX_SPAWN_SETSID);
  // Responsible for itself, not through the daemon's helper, which ends with the daemon. Not in the SDK's headers;
  // without it the server works as before, and is asked about once the daemon restarts.
  int (*disclaim)(posix_spawnattr_t *, int) = dlsym(RTLD_DEFAULT, "responsibility_spawnattrs_setdisclaim");
  if (disclaim) disclaim(&attr, 1);
  posix_spawn_file_actions_addopen(&files, 0, "/dev/null", O_RDONLY, 0);
  posix_spawn_file_actions_addinherit_np(&files, 1);
  posix_spawn_file_actions_addinherit_np(&files, 2);
  posix_spawn_file_actions_adddup2(&files, result[1], 3);
  pid_t child;
  int err = posix_spawn(&child, self_path, &files, &attr, args, environ);
  if (err != 0) return fail("serve", err);
  close(result[1]);
  unsigned char code = FAILED;
  while (read(result[0], &code, 1) < 0 && errno == EINTR) {}
  return code;
}

// The detached half of `hold`: reports the command's exit code on fd 3, then waits for the server to end.
static int serve(char **command) {
  signal(SIGHUP, SIG_IGN);
  int out[2];
  if (pipe(out) != 0) return fail("pipe", errno);
  posix_spawnattr_t attr;
  posix_spawn_file_actions_t files;
  prepare(&attr, &files, 0);
  posix_spawn_file_actions_addinherit_np(&files, 0);
  posix_spawn_file_actions_adddup2(&files, out[1], 1);
  posix_spawn_file_actions_addinherit_np(&files, 2);
  pid_t child;
  int err = posix_spawn(&child, command[0], &files, &attr, command, environ);
  if (err != 0) return fail(command[0], err);
  close(out[1]);
  char text[64];
  size_t length = 0;
  for (;;) {
    char chunk[256];
    ssize_t n = read(out[0], chunk, sizeof chunk);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) break;
    write(1, chunk, (size_t)n);
    for (ssize_t i = 0; i < n && length < sizeof text - 1; i++) text[length++] = chunk[i];
  }
  text[length] = 0;
  unsigned char code = (unsigned char)wait_for(child);
  write(3, &code, 1);
  close(3);
  int null = open("/dev/null", O_RDWR);
  dup2(null, 1);
  dup2(null, 2);

  pid_t server = atoi(text);
  if (code != 0 || server <= 1) return code;
  int queue = kqueue();
  struct kevent event;
  EV_SET(&event, server, EVFILT_PROC, EV_ADD, NOTE_EXIT, 0, NULL);
  // Registering fails when the server is gone already.
  if (kevent(queue, &event, 1, NULL, 0, NULL) != 0) return 0;
  while (kevent(queue, NULL, 0, &event, 1, NULL) < 0 && errno == EINTR) {}
  return 0;
}

static int check(pid_t server, const char *probe) {
  const char *access = "unknown";
  struct passwd *user = getpwuid(getuid());
  char path[1024];
  if (!probe && user) {
    // Readable with Full Disk Access only. Being refused shows no prompt; it lists the helper in System Settings.
    snprintf(path, sizeof path, "%s/Library/Application Support/com.apple.TCC/TCC.db", user->pw_dir);
    probe = path;
  }
  if (probe) {
    int fd = open(probe, O_RDONLY);
    if (fd >= 0) access = "granted";
    else if (errno == EPERM || errno == EACCES) access = "denied";
    if (fd >= 0) close(fd);
  }
  const char *held = "false";
  pid_t (*responsible)(pid_t) = dlsym(RTLD_DEFAULT, "responsibility_get_pid_responsible_for_pid");
  char owner[PROC_PIDPATHINFO_MAXSIZE] = "";
  if (server > 1 && responsible && proc_pidpath(responsible(server), owner, sizeof owner) > 0 &&
      strcmp(owner, self_path) == 0)
    held = "true";
  printf("{\"fullDiskAccess\":\"%s\",\"held\":%s}\n", access, held);
  return 0;
}

int main(int argc, char **argv) {
  if (proc_pidpath(getpid(), self_path, sizeof self_path) <= 0) return fail("proc_pidpath", errno);
  const char *mode = argc > 1 ? argv[1] : "";
  if (!strcmp(mode, "version")) return printf("%d\n", HELPER_VERSION) < 0;
  if (!strcmp(mode, "check")) return check(argc > 2 ? atoi(argv[2]) : 0, argc > 3 ? argv[3] : NULL);
  if (argc > 2 && !strcmp(mode, "run")) return run(argv + 2);
  if (argc > 2 && !strcmp(mode, "hold")) return hold(argv + 2, argc - 2);
  if (argc > 2 && !strcmp(mode, "serve")) return serve(argv + 2);
  // Opened from Finder: nothing to do.
  return 0;
}
