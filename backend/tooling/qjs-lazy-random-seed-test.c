#include "quickjs.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>

static long clock_us;
static int clock_reads;

int __wrap_gettimeofday(struct timeval *tv, void *tz)
{
    (void)tz;
    ++clock_reads;
    tv->tv_sec = 0;
    tv->tv_usec = clock_us;
    return 0;
}

static void require(int condition, const char *message)
{
    if (!condition) {
        fprintf(stderr, "%s\n", message);
        exit(1);
    }
}

static double eval(JSContext *ctx, const char *source)
{
    double number;
    JSValue value = JS_Eval(ctx, source, strlen(source), "test.js", JS_EVAL_TYPE_GLOBAL);
    require(!JS_IsException(value) && JS_ToFloat64(ctx, &number, value) == 0,
            "expected a numeric JS result");
    JS_FreeValue(ctx, value);
    return number;
}

static double random_after_startup(JSRuntime *rt, long startup_us, long request_us)
{
    clock_us = startup_us;
    clock_reads = 0;
    JSContext *ctx = JS_NewContext(rt);
    require(ctx != NULL, "could not start QuickJS");
    require(eval(ctx, "Math.abs(-42)") == 42, "could not run startup JS");
    require(clock_reads == 0, "startup read the wall clock without using randomness");

    clock_us = request_us;
    double first = eval(ctx, "Math.random()");
    require(first > 0 && first < 1, "first draw did not yield a nonzero fraction");
    require(clock_reads == 1, "first draw did not seed from the request clock");

    clock_us = request_us + 1;
    double second = eval(ctx, "Math.random()");
    require(second >= 0 && second < 1 && second != first, "second draw did not advance");
    require(clock_reads == 1, "second draw read the clock again");

    JS_FreeContext(ctx);
    return first;
}

int main(void)
{
    JSRuntime *rt = JS_NewRuntime();
    require(rt != NULL, "could not start the runtime");
    double first = random_after_startup(rt, 100, 200);
    require(first == random_after_startup(rt, 101, 200), "startup clock changed the draw");
    require(first != random_after_startup(rt, 100, 201), "request clock did not change the draw");
    random_after_startup(rt, 100, 0);
    JS_FreeRuntime(rt);
    puts("QuickJS random seed test passed");
    return 0;
}
