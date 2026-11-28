#define _GNU_SOURCE
#include <errno.h>
#include <stddef.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <dlfcn.h>
#include <sys/socket.h>
#include <sys/un.h>

/* =========================================================================
 * 1. Hyprland IPC Translation Hooks (connect, write, send, close)
 * Translates legacy Hyprland v1 dispatch syntax to Hyprland Lua dispatch
 * ========================================================================= */

typedef int (*connect_fn)(int sockfd, const struct sockaddr *addr, socklen_t addrlen);
typedef ssize_t (*write_fn)(int fd, const void *buf, size_t count);
typedef ssize_t (*send_fn)(int fd, const void *buf, size_t count, int flags);
typedef int (*close_fn)(int fd);

static _Atomic connect_fn real_connect = NULL;
static _Atomic write_fn real_write = NULL;
static _Atomic send_fn real_send = NULL;
static _Atomic close_fn real_close = NULL;

#define MAX_FD 65536
static _Atomic unsigned char is_hypr_cmd_sock[MAX_FD];

static int escape_lua_string(const char *input, char *output, size_t output_max) {
    size_t j = 0;
    for (size_t i = 0; input[i] != '\0'; i++) {
        unsigned char ch = (unsigned char)input[i];
        if (ch < 0x20) return 0;
        if (ch == '"' || ch == '\\') {
            if (j + 2 >= output_max) return 0;
            output[j++] = '\\';
        } else if (j + 1 >= output_max) {
            return 0;
        }
        output[j++] = (char)ch;
    }
    output[j] = '\0';
    return 1;
}

__attribute__((constructor))
static void init_hooks(void) {
    if (!atomic_load_explicit(&real_connect, memory_order_relaxed)) {
        atomic_store_explicit(&real_connect, (connect_fn)dlsym(RTLD_NEXT, "connect"), memory_order_release);
    }
    if (!atomic_load_explicit(&real_write, memory_order_relaxed)) {
        atomic_store_explicit(&real_write, (write_fn)dlsym(RTLD_NEXT, "write"), memory_order_release);
    }
    if (!atomic_load_explicit(&real_send, memory_order_relaxed)) {
        atomic_store_explicit(&real_send, (send_fn)dlsym(RTLD_NEXT, "send"), memory_order_release);
    }
    if (!atomic_load_explicit(&real_close, memory_order_relaxed)) {
        atomic_store_explicit(&real_close, (close_fn)dlsym(RTLD_NEXT, "close"), memory_order_release);
    }
}

int connect(int sockfd, const struct sockaddr *addr, socklen_t addrlen) {
    connect_fn fn = atomic_load_explicit(&real_connect, memory_order_acquire);
    if (!fn) {
        init_hooks();
        fn = atomic_load_explicit(&real_connect, memory_order_acquire);
    }
    if (sockfd >= 0 && sockfd < MAX_FD) {
        atomic_store_explicit(&is_hypr_cmd_sock[sockfd], 0, memory_order_relaxed);
    }
    int res = fn(sockfd, addr, addrlen);
    int saved_errno = errno;
    if ((res == 0 || (res < 0 && saved_errno == EINPROGRESS)) &&
        addr && addr->sa_family == AF_UNIX &&
        addrlen > (socklen_t)offsetof(struct sockaddr_un, sun_path)) {
        const struct sockaddr_un *un = (const struct sockaddr_un *)addr;
        size_t max_path = (size_t)addrlen - offsetof(struct sockaddr_un, sun_path);
        if (max_path > sizeof(un->sun_path)) {
            max_path = sizeof(un->sun_path);
        }
        if (max_path > 0 && un->sun_path[0] != '\0') {
            size_t len = strnlen(un->sun_path, max_path);
            // Match .socket.sock (Hyprland command socket), but NOT .socket2.sock (events)
            if (len >= 12 && memcmp(un->sun_path + len - 12, ".socket.sock", 12) == 0) {
                if (sockfd >= 0 && sockfd < MAX_FD) {
                    atomic_store_explicit(&is_hypr_cmd_sock[sockfd], 1, memory_order_relaxed);
                }
            }
        }
    }
    errno = saved_errno;
    return res;
}

int close(int fd) {
    close_fn fn = atomic_load_explicit(&real_close, memory_order_acquire);
    if (!fn) {
        init_hooks();
        fn = atomic_load_explicit(&real_close, memory_order_acquire);
    }
    if (fd >= 0 && fd < MAX_FD) {
        atomic_store_explicit(&is_hypr_cmd_sock[fd], 0, memory_order_relaxed);
    }
    return fn(fd);
}

static int translate_hypr_cmd(const char *buf, size_t count, char *out, size_t out_max) {
    const char *cmd = buf;
    if (count > 0 && *cmd == '/') {
        cmd++;
        count--;
    }
    if (count < 9 || strncmp(cmd, "dispatch ", 9) != 0) {
        return 0;
    }
    const char *args = cmd + 9;
    size_t args_len = count - 9;

    // 1. workspace <id/name>
    if (args_len >= 10 && strncmp(args, "workspace ", 10) == 0) {
        const char *ws = args + 10;
        size_t ws_len = args_len - 10;
        char ws_buf[128] = {0};
        if (ws_len >= sizeof(ws_buf)) ws_len = sizeof(ws_buf) - 1;
        memcpy(ws_buf, ws, ws_len);
        while (ws_len > 0 && (ws_buf[ws_len - 1] == '\n' || ws_buf[ws_len - 1] == ' ' || ws_buf[ws_len - 1] == '\r')) {
            ws_buf[--ws_len] = '\0';
        }
        char escaped[256] = {0};
        if (!escape_lua_string(ws_buf, escaped, sizeof(escaped))) return 0;
        snprintf(out, out_max, "/dispatch hl.dsp.focus({ workspace = \"%s\" })", escaped);
        return 1;
    }

    // 2. focusworkspaceoncurrentmonitor <id/name>
    if (args_len >= 31 && strncmp(args, "focusworkspaceoncurrentmonitor ", 31) == 0) {
        const char *ws = args + 31;
        size_t ws_len = args_len - 31;
        char ws_buf[128] = {0};
        if (ws_len >= sizeof(ws_buf)) ws_len = sizeof(ws_buf) - 1;
        memcpy(ws_buf, ws, ws_len);
        while (ws_len > 0 && (ws_buf[ws_len - 1] == '\n' || ws_buf[ws_len - 1] == ' ' || ws_buf[ws_len - 1] == '\r')) {
            ws_buf[--ws_len] = '\0';
        }
        char escaped[256] = {0};
        if (!escape_lua_string(ws_buf, escaped, sizeof(escaped))) return 0;
        snprintf(out, out_max, "/dispatch hl.dsp.focus({ workspace = \"%s\", on_current_monitor = true })", escaped);
        return 1;
    }

    // 3. togglespecialworkspace [<name>]
    if (args_len >= 22 && strncmp(args, "togglespecialworkspace", 22) == 0 &&
        (args_len == 22 || args[22] == ' ' || args[22] == '\n' || args[22] == '\r')) {
        const char *ws = args + 22;
        size_t ws_len = args_len - 22;
        if (ws_len > 0 && *ws == ' ') {
            ws++;
            ws_len--;
        }
        char ws_buf[128] = {0};
        if (ws_len >= sizeof(ws_buf)) ws_len = sizeof(ws_buf) - 1;
        memcpy(ws_buf, ws, ws_len);
        while (ws_len > 0 && (ws_buf[ws_len - 1] == '\n' || ws_buf[ws_len - 1] == ' ' || ws_buf[ws_len - 1] == '\r')) {
            ws_buf[--ws_len] = '\0';
        }
        if (ws_len == 0) {
            snprintf(out, out_max, "/dispatch hl.dsp.workspace.toggle_special()");
        } else {
            char escaped[256] = {0};
            if (!escape_lua_string(ws_buf, escaped, sizeof(escaped))) return 0;
            snprintf(out, out_max, "/dispatch hl.dsp.workspace.toggle_special(\"%s\")", escaped);
        }
        return 1;
    }

    return 0;
}

static int write_all(write_fn fn, int fd, const char *buf, size_t len) {
    size_t sent = 0;
    while (sent < len) {
        ssize_t n = fn(fd, buf + sent, len - sent);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) {
            errno = EPIPE;
            return -1;
        }
        sent += (size_t)n;
    }
    return 0;
}

static int send_all(send_fn fn, int fd, const char *buf, size_t len, int flags) {
    size_t sent = 0;
    while (sent < len) {
        ssize_t n = fn(fd, buf + sent, len - sent, flags);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) {
            errno = EPIPE;
            return -1;
        }
        sent += (size_t)n;
    }
    return 0;
}

ssize_t write(int fd, const void *buf, size_t count) {
    write_fn fn = atomic_load_explicit(&real_write, memory_order_acquire);
    if (!fn) {
        init_hooks();
        fn = atomic_load_explicit(&real_write, memory_order_acquire);
    }
    if (fd >= 0 && fd < MAX_FD &&
        atomic_load_explicit(&is_hypr_cmd_sock[fd], memory_order_relaxed) &&
        count > 0) {
        char translated[512];
        if (translate_hypr_cmd((const char *)buf, count, translated, sizeof(translated))) {
            size_t tlen = strlen(translated);
            return write_all(fn, fd, translated, tlen) < 0 ? -1 : (ssize_t)count;
        }
    }
    return fn(fd, buf, count);
}

ssize_t send(int fd, const void *buf, size_t count, int flags) {
    send_fn fn = atomic_load_explicit(&real_send, memory_order_acquire);
    if (!fn) {
        init_hooks();
        fn = atomic_load_explicit(&real_send, memory_order_acquire);
    }
    if (fd >= 0 && fd < MAX_FD &&
        atomic_load_explicit(&is_hypr_cmd_sock[fd], memory_order_relaxed) &&
        count > 0) {
        char translated[512];
        if (translate_hypr_cmd((const char *)buf, count, translated, sizeof(translated))) {
            size_t tlen = strlen(translated);
            return send_all(fn, fd, translated, tlen, flags) < 0 ? -1 : (ssize_t)count;
        }
    }
    return fn(fd, buf, count, flags);
}

/* =========================================================================
 * 2. GTK Tooltip Positioning Hook
 * Intercepts gdk_window_move_to_rect for tooltips so they appear vertically
 * centered relative to the hovered icon and extend outward to the right
 * instead of dropping to the bottom.
 * ========================================================================= */

typedef void GdkWindow;
typedef struct {
    int x;
    int y;
    int width;
    int height;
} GdkRectangle;

typedef enum {
  GDK_GRAVITY_NORTH_WEST = 1,
  GDK_GRAVITY_NORTH,
  GDK_GRAVITY_NORTH_EAST,
  GDK_GRAVITY_WEST,
  GDK_GRAVITY_CENTER,
  GDK_GRAVITY_EAST,
  GDK_GRAVITY_SOUTH_WEST,
  GDK_GRAVITY_SOUTH,
  GDK_GRAVITY_SOUTH_EAST,
  GDK_GRAVITY_STATIC
} GdkGravity;

typedef enum {
  GDK_ANCHOR_FLIP_X   = 1 << 0,
  GDK_ANCHOR_FLIP_Y   = 1 << 1,
  GDK_ANCHOR_SLIDE_X  = 1 << 2,
  GDK_ANCHOR_SLIDE_Y  = 1 << 3,
  GDK_ANCHOR_RESIZE_X = 1 << 4,
  GDK_ANCHOR_RESIZE_Y = 1 << 5,
  GDK_ANCHOR_FLIP_RADIAL = 1 << 6
} GdkAnchorHints;

typedef void (*gdk_move_fn)(GdkWindow *window,
                            const GdkRectangle *rect,
                            GdkGravity rect_anchor,
                            GdkGravity window_anchor,
                            GdkAnchorHints anchor_hints,
                            int rect_anchor_dx,
                            int rect_anchor_dy);
typedef void (*gdk_user_data_fn)(GdkWindow *window, void **data);
typedef const char *(*g_type_name_fn)(void *instance);

static _Atomic gdk_move_fn real_gdk_window_move_to_rect = NULL;
static _Atomic gdk_user_data_fn real_gdk_window_get_user_data = NULL;
static _Atomic g_type_name_fn real_g_type_name_from_instance = NULL;

void gdk_window_move_to_rect(GdkWindow *window,
                             const GdkRectangle *rect,
                             GdkGravity rect_anchor,
                             GdkGravity window_anchor,
                             GdkAnchorHints anchor_hints,
                             int rect_anchor_dx,
                             int rect_anchor_dy) {
    gdk_move_fn move_fn = atomic_load_explicit(&real_gdk_window_move_to_rect, memory_order_acquire);
    if (!move_fn) {
        move_fn = (gdk_move_fn)dlsym(RTLD_NEXT, "gdk_window_move_to_rect");
        atomic_store_explicit(&real_gdk_window_move_to_rect, move_fn, memory_order_release);
    }
    if (!move_fn) return;

    gdk_user_data_fn user_data_fn = atomic_load_explicit(&real_gdk_window_get_user_data, memory_order_acquire);
    if (!user_data_fn) {
        user_data_fn = (gdk_user_data_fn)dlsym(RTLD_DEFAULT, "gdk_window_get_user_data");
        atomic_store_explicit(&real_gdk_window_get_user_data, user_data_fn, memory_order_release);
    }
    g_type_name_fn type_name_fn = atomic_load_explicit(&real_g_type_name_from_instance, memory_order_acquire);
    if (!type_name_fn) {
        type_name_fn = (g_type_name_fn)dlsym(RTLD_DEFAULT, "g_type_name_from_instance");
        atomic_store_explicit(&real_g_type_name_from_instance, type_name_fn, memory_order_release);
    }

    void *user_data = NULL;
    const char *type_name = NULL;
    if (window && user_data_fn) {
        user_data_fn(window, &user_data);
        if (user_data && type_name_fn) {
            type_name = type_name_fn(user_data);
        }
    }

    if (type_name && (strstr(type_name, "Tooltip") != NULL || strcmp(type_name, "GtkTooltipWindow") == 0)) {
        // Vertical bar on left: anchor tooltip to EAST of the bar (x=50), extending to WEST (rightward)
        // Vertically centered relative to the hovered icon (dy = 0)
        GdkRectangle mod_rect;
        if (rect) {
            mod_rect = *rect;
            mod_rect.x = 0;
            mod_rect.width = 50; // Bar width is 50px
        }

        move_fn(window,
                rect ? &mod_rect : NULL,
                GDK_GRAVITY_EAST,
                GDK_GRAVITY_WEST,
                GDK_ANCHOR_FLIP_X | GDK_ANCHOR_SLIDE_Y,
                8,  // 8px gap to the right of the bar border
                0); // 0 vertical offset -> centered vertically
        return;
    }

    move_fn(window, rect, rect_anchor, window_anchor, anchor_hints, rect_anchor_dx, rect_anchor_dy);
}
