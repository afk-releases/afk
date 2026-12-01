/* LD_PRELOAD (x86_64, by raw syscall): CLOCK_REALTIME (and gettimeofday, time) shifted by $RR_CLOCK_OFFSET seconds; no libc of its own,
   so the same .so loads under musl (the CLI) and glibc (the shell's programs). */
#include <time.h>
#include <sys/time.h>
extern char *getenv(const char *);
static long off;
static long sc2(long n, long a, long b) {
  long r; __asm__ volatile ("syscall" : "=a"(r) : "a"(n), "D"(a), "S"(b) : "rcx", "r11", "memory"); return r;
}
static long num(const char *s) { long v = 0, g = 1; if (*s == '-') { g = -1; s++; } while (*s >= '0' && *s <= '9') v = v * 10 + (*s++ - '0'); return g * v; }
__attribute__((constructor)) static void init(void) { const char *s = getenv("RR_CLOCK_OFFSET"); if (s) off = num(s); }
static int real(int clk) { return clk == CLOCK_REALTIME || clk == CLOCK_REALTIME_COARSE || clk == 8 /* REALTIME_ALARM */; }
int clock_gettime(clockid_t clk, struct timespec *ts) {
  long r = sc2(228, clk, (long)ts); if (r < 0) return -1;
  if (real(clk)) ts->tv_sec += off; return 0;
}
int __clock_gettime(clockid_t clk, struct timespec *ts) { return clock_gettime(clk, ts); }
int gettimeofday(struct timeval *tv, void *tz) {
  struct timespec ts; if (clock_gettime(CLOCK_REALTIME, &ts)) return -1;
  if (tv) { tv->tv_sec = ts.tv_sec; tv->tv_usec = ts.tv_nsec / 1000; } return 0;
}
time_t time(time_t *t) { struct timespec ts; clock_gettime(CLOCK_REALTIME, &ts); if (t) *t = ts.tv_sec; return ts.tv_sec; }
