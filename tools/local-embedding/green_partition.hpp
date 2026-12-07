// The CUDA green context assigns a bounded, device-aligned SM partition to this worker.
// CUPTI identifies the streams actually used to launch ggml/cuBLAS work.
#pragma once
#include <cuda.h>
#include <cupti.h>
#include <atomic>
#include <mutex>
#include <set>
#include <stdexcept>
#include <string>

class GreenPartition {
    using StreamKey = std::pair<CUcontext, CUstream>;
    CUgreenCtx green = nullptr;
    CUcontext context = nullptr, original = nullptr;
    CUpti_SubscriberHandle subscriber = nullptr;
    std::mutex lock;
    std::set<StreamKey> streams, checked;

    static void driver(CUresult rc, const char *op) {
        if (rc == CUDA_SUCCESS)
            return;
        const char *why = nullptr;
        cuGetErrorName(rc, &why);
        throw std::runtime_error(std::string(op) + ": " + (why ? why : "CUDA error"));
    }
    static void trace_result(CUptiResult rc, const char *op) {
        if (rc != CUPTI_SUCCESS)
            throw std::runtime_error(std::string(op) + " CUPTI status " + std::to_string(int(rc)));
    }
    static void CUPTIAPI callback(void *user, CUpti_CallbackDomain domain, CUpti_CallbackId id,
                                  const void *raw) {
        if (domain != CUPTI_CB_DOMAIN_DRIVER_API)
            return;
        auto *d = static_cast<const CUpti_CallbackData *>(raw);
        if (d->callbackSite != CUPTI_API_ENTER || !d->functionParams)
            return;
        CUstream stream = nullptr;
        switch (id) {
        case CUPTI_DRIVER_TRACE_CBID_cuLaunchKernel:
        case CUPTI_DRIVER_TRACE_CBID_cuLaunchKernel_ptsz:
            stream = static_cast<const cuLaunchKernel_params *>(d->functionParams)->hStream;
            break;
        case CUPTI_DRIVER_TRACE_CBID_cuLaunchKernelEx:
        case CUPTI_DRIVER_TRACE_CBID_cuLaunchKernelEx_ptsz:
            stream = static_cast<const cuLaunchKernelEx_params *>(d->functionParams)->config->hStream;
            break;
        case CUPTI_DRIVER_TRACE_CBID_cuLaunchCooperativeKernel:
        case CUPTI_DRIVER_TRACE_CBID_cuLaunchCooperativeKernel_ptsz:
            stream = static_cast<const cuLaunchCooperativeKernel_params *>(d->functionParams)->hStream;
            break;
        case CUPTI_DRIVER_TRACE_CBID_cuGraphLaunch:
        case CUPTI_DRIVER_TRACE_CBID_cuGraphLaunch_ptsz:
            stream = static_cast<const cuGraphLaunch_params *>(d->functionParams)->hStream;
            break;
        default:
            return;
        }
        auto *self = static_cast<GreenPartition *>(user);
        self->launches.fetch_add(1, std::memory_order_relaxed);
        static thread_local StreamKey last{};
        static thread_local bool seen = false;
        const StreamKey key{d->context, stream};
        if (!seen || key != last) {
            std::lock_guard<std::mutex> guard(self->lock);
            self->streams.insert(key);
            last = key;
            seen = true;
        }
    }

  public:
    std::atomic<uint64_t> launches{0};
    unsigned total = 0, assigned = 0;
    void start(unsigned percent) {
        driver(cuInit(0), "cuInit");
        driver(cuCtxGetCurrent(&original), "original context");
        CUdevice dev;
        driver(cuDeviceGet(&dev, 0), "cuDeviceGet");
        CUdevResource device{}, part{}, remaining{};
        driver(cuDeviceGetDevResource(dev, &device, CU_DEV_RESOURCE_TYPE_SM), "physical SMs");
        total = device.sm.smCount;
        const unsigned alignment = std::max(1u, device.sm.smCoscheduledAlignment);
        const unsigned budget = (total * percent / 100 / alignment) * alignment;
        if (budget < device.sm.minSmPartitionSize)
            throw std::runtime_error("gpuPercent is below the minimum SM partition");
        unsigned groups = 1;
        driver(cuDevSmResourceSplitByCount(&part, &groups, &device, &remaining, 0, budget), "SM split");
        if (groups != 1 || !part.sm.smCount || part.sm.smCount > budget)
            throw std::runtime_error("SM partition exceeds gpuPercent");
        CUdevResourceDesc desc{};
        driver(cuDevResourceGenerateDesc(&desc, &part, 1), "resource descriptor");
        driver(cuGreenCtxCreate(&green, desc, dev, CU_GREEN_CTX_DEFAULT_STREAM), "green context");
        driver(cuCtxFromGreenCtx(&context, green), "context handle");
        driver(cuCtxSetCurrent(context), "select green context");
        CUdevResource got{};
        driver(cuCtxGetDevResource(context, &got, CU_DEV_RESOURCE_TYPE_SM), "assigned SMs");
        assigned = got.sm.smCount;
        if (assigned != part.sm.smCount)
            throw std::runtime_error("invalid context allocation");
        std::fprintf(stderr, "[green] capacity %u/%u SM\n", assigned, total);
    }
    void enter() { driver(cuCtxSetCurrent(context), "enter compute context"); }
    void leave() { driver(cuCtxSetCurrent(original), "restore I/O context"); }
    void watch_launches() {
        CUcontext now = nullptr;
        driver(cuCtxGetCurrent(&now), "current context");
        if (now != context)
            throw std::runtime_error("ggml changed the selected green context");
        trace_result(cuptiSubscribe(&subscriber, callback, this), "subscribe");
        for (auto id :
             {CUPTI_DRIVER_TRACE_CBID_cuLaunchKernel, CUPTI_DRIVER_TRACE_CBID_cuLaunchKernel_ptsz,
              CUPTI_DRIVER_TRACE_CBID_cuLaunchKernelEx, CUPTI_DRIVER_TRACE_CBID_cuLaunchKernelEx_ptsz,
              CUPTI_DRIVER_TRACE_CBID_cuGraphLaunch, CUPTI_DRIVER_TRACE_CBID_cuGraphLaunch_ptsz,
              CUPTI_DRIVER_TRACE_CBID_cuLaunchCooperativeKernel,
              CUPTI_DRIVER_TRACE_CBID_cuLaunchCooperativeKernel_ptsz})
            trace_result(cuptiEnableCallback(1, subscriber, CUPTI_CB_DOMAIN_DRIVER_API, id),
                         "enable launch verification");
    }
    void verify(uint64_t before) {
        if (launches.load(std::memory_order_relaxed) <= before)
            throw std::runtime_error("no CUDA launch observed for embedding");
        std::lock_guard<std::mutex> guard(lock);
        for (const auto &[ctx, stream] : streams) {
            CUdevResource got{};
            if (stream && stream != CU_STREAM_LEGACY && stream != CU_STREAM_PER_THREAD) {
                CUgreenCtx owner = nullptr;
                driver(cuStreamGetGreenCtx(stream, &owner), "CUPTI launch stream ownership");
                if (owner != green)
                    throw std::runtime_error("kernel stream outside the green context");
                driver(cuStreamGetDevResource(stream, &got, CU_DEV_RESOURCE_TYPE_SM),
                       "CUPTI launch stream SM count");
            } else {
                if (ctx != context)
                    throw std::runtime_error("default launch stream outside the green context");
                driver(cuCtxGetDevResource(ctx, &got, CU_DEV_RESOURCE_TYPE_SM),
                       "default launch stream SM count");
            }
            if (got.sm.smCount != assigned)
                throw std::runtime_error("unexpected SM count on execution stream");
            if (checked.emplace(ctx, stream).second) {
                std::fprintf(stderr, "[green] verified kernel stream %p SM=%u\n", static_cast<void *>(stream),
                             got.sm.smCount);
            }
        }
    }
    void stop_trace() {
        trace_result(cuptiUnsubscribe(subscriber), "unsubscribe");
        std::fprintf(stderr, "[green] verified launches=%llu streams=%zu SM=%u/%u\n",
                     static_cast<unsigned long long>(launches.load()), checked.size(), assigned, total);
    }
    void close() {
        leave();
        driver(cuGreenCtxDestroy(green), "destroy green context");
    }
    uint32_t stream_count() {
        std::lock_guard<std::mutex> guard(lock);
        return static_cast<uint32_t>(checked.size());
    }
};
