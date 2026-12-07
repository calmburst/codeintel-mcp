#pragma once
#include <chrono>
#include <cstdint>
#include <stdexcept>
#include <string>
#include <thread>
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <fcntl.h>
#include <io.h>
#else
#include <fcntl.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>
#endif

// Layout shared with governor.SharedControl. The 64-bit heartbeat is aligned.
struct Control {
    volatile int32_t duty_per_thousand;
    volatile int32_t stop;
    volatile uint64_t heartbeat_ms;
};
static_assert(sizeof(Control) == 16);

class ControlView {
  public:
    const Control *state = nullptr;
#ifdef _WIN32
    HANDLE mapping = nullptr, timer = nullptr;
    static uint64_t tick() { return GetTickCount64(); }
    explicit ControlView(const char *name) {
        mapping = OpenFileMappingA(FILE_MAP_READ, FALSE, name);
        if (mapping)
            state =
                static_cast<const Control *>(MapViewOfFile(mapping, FILE_MAP_READ, 0, 0, sizeof(Control)));
        timer =
            CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS);
        if (!state || !timer)
            throw std::runtime_error("cannot open GPU supervisor control or timer");
    }
    void wait(double seconds) {
        LARGE_INTEGER due;
        due.QuadPart = -std::max<LONGLONG>(1, static_cast<LONGLONG>(1e7 * seconds));
        if (!SetWaitableTimer(timer, &due, 0, nullptr, nullptr, FALSE))
            std::_Exit(33);
        WaitForSingleObject(timer, INFINITE);
    }
    ~ControlView() {
        UnmapViewOfFile(state);
        CloseHandle(mapping);
        CloseHandle(timer);
    }
#else
    static uint64_t tick() {
        timespec t{};
        clock_gettime(CLOCK_MONOTONIC, &t);
        return static_cast<uint64_t>(t.tv_sec) * 1000 + t.tv_nsec / 1000000;
    }
    explicit ControlView(const char *name) {
        const std::string path = std::string("/") + name;
        const int fd = shm_open(path.c_str(), O_RDONLY, 0);
        if (fd < 0)
            throw std::runtime_error("cannot open GPU supervisor control");
        void *ptr = mmap(nullptr, sizeof(Control), PROT_READ, MAP_SHARED, fd, 0);
        ::close(fd);
        if (ptr == MAP_FAILED)
            throw std::runtime_error("cannot map GPU supervisor control");
        state = static_cast<const Control *>(ptr);
    }
    void wait(double seconds) { std::this_thread::sleep_for(std::chrono::duration<double>(seconds)); }
    ~ControlView() { munmap(const_cast<Control *>(state), sizeof(Control)); }
#endif
};
