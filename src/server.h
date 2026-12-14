#include <libwebsockets.h>
#include <stdbool.h>
#include <time.h>
#include <uv.h>

#include "pty.h"

// client message
#define INPUT '0'
#define RESIZE_TERMINAL '1'
#define PAUSE '2'
#define RESUME '3'
#define JSON_DATA '{'

// server message
#define OUTPUT '0'
#define SET_WINDOW_TITLE '1'
#define SET_PREFERENCES '2'

// url paths
struct endpoints {
  char *ws;
  char *index;
  char *token;
  char *parent;
};

extern volatile bool force_exit;
extern struct lws_context *context;
extern struct server *server;
extern struct endpoints endpoints;

struct pss_http {
  char path[128];
  char *buffer;
  char *ptr;
  size_t len;
};

#define PTY_OUT_BUF_SIZE 65536
#define PTY_COALESCE_THRESHOLD 32768
#define PTY_COALESCE_WINDOW_MS 4
#define PTY_COALESCE_DELAY_MS 2

struct pss_tty {
  bool initialized;
  int initial_cmd_index;
  bool authenticated;
  char user[30];
  char address[50];
  char path[128];
  char **args;
  int argc;

  struct lws *wsi;
  char *buffer;
  size_t len;

  pty_process *process;
  unsigned char *out_buf;   // reusable buffer of size LWS_PRE + 1 + PTY_OUT_BUF_SIZE
  size_t out_len;           // pending payload bytes at out_buf + LWS_PRE + 1
  uv_timer_t *flush_timer;  // adaptive output coalescing timer
  bool flush_timer_active;
  uint64_t last_write_ms;

  int lws_close_status;
};

typedef struct {
  struct pss_tty *pss;
  bool ws_closed;
} pty_ctx_t;

typedef struct failed_attempt {
  char ip[50];
  time_t timestamp;
  struct failed_attempt *next;
} failed_attempt_t;

struct server {
  int client_count;        // client count
  char *prefs_json;        // client preferences
  char *credential;        // encoded basic auth credential
  char *auth_header;       // header name used for auth proxy
  char *index;             // custom index.html
  char *command;           // full command line
  char **argv;             // command with arguments
  int argc;                // command + arguments count
  char *cwd;               // working directory
  int sig_code;            // close signal
  char sig_name[20];       // human readable signal string
  bool url_arg;            // allow client to send cli arguments in URL
  bool writable;           // whether clients to write to the TTY
  bool check_origin;       // whether allow websocket connection from different origin
  int max_clients;         // maximum clients to support
  bool once;               // whether accept only one client and exit on disconnection
  bool exit_no_conn;       // whether exit on all clients disconnection
  char socket_path[255];   // UNIX domain socket path
  char terminal_type[30];  // terminal type to report
  bool rate_limit;         // whether to enable IP rate-limiting
  failed_attempt_t *failed_attempts; // list of failed attempts

  uv_loop_t *loop;         // the libuv event loop
};

void add_failed_attempt(const char *ip);
bool is_ip_blocked(const char *ip);
