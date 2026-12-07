// Managed GPU embedding worker for the llama.cpp b12977 C ABI.
// The scheduler synchronizes a graph segment before the observation callback.
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <stdexcept>
#include <string>
#include <vector>
#include "control.hpp"
#include "llama.h"
#include "green_partition.hpp"

using Clock = std::chrono::steady_clock;
using FractionalSeconds = std::chrono::duration<double>;

struct Gate {
    ControlView &control;
    const Control *supervisor = nullptr;
    GreenPartition *stream_setup = nullptr;
    int nodes_per_group = 8;
    int pending = 0;
    int groups = 0;
    int duty_at_start = 0;
    double active = 0, resting = 0, longest = 0, rest_debt = 0;
    Clock::time_point started;
    int permission() const {
        while (true) {
            const auto heartbeat = supervisor->heartbeat_ms;
            const auto now = ControlView::tick();
            const auto age = now >= heartbeat ? now - heartbeat : 0;
            if (supervisor->stop || age > 4000)
                std::_Exit(32);
            const auto duty = supervisor->duty_per_thousand;
            if (age <= 350 && duty > 0)
                return std::min<int>(680, duty);
            std::this_thread::sleep_for(std::chrono::milliseconds(4));
        }
    }

    void start_group() {
        duty_at_start = permission();
        if (stream_setup)
            stream_setup->enter();
        started = Clock::now();
    }

    void settle(bool last) {
        if (pending) {
            const double seconds = FractionalSeconds(Clock::now() - started).count();
            if (stream_setup)
                stream_setup->leave();
            active += seconds;
            longest = std::max(longest, seconds);
            // Charge the whole synchronized interval (including dispatch) as active time.
            rest_debt += seconds * (1000.0 / duty_at_start - 1.0);
            ++groups;
            pending = 0;
        }
        // Defer at most 0.6 ms of rest. Settle the entire balance on every request.
        if (rest_debt <= 0 || (!last && rest_debt < 0.0006))
            return;
        const auto begin = Clock::now();
        const auto deadline = begin + FractionalSeconds(rest_debt);
        while (true) {
            if (supervisor->stop)
                std::_Exit(32);
            const double left = FractionalSeconds(deadline - Clock::now()).count();
            if (left <= 0)
                break;
            control.wait(std::min(left, 0.02));
        }
        const double slept = FractionalSeconds(Clock::now() - begin).count();
        resting += slept;
        // Windows sometimes wakes later than requested. Credit at most 0.8 ms of
        // rest already paid within this request, without spending future idle time.
        rest_debt = std::max(-0.0008, rest_debt - slept);
    }
};

static bool checkpoint(ggml_tensor *, bool ask, void *context) {
    auto &gate = *static_cast<Gate *>(context);
    if (ask) {
        if (!gate.pending)
            gate.start_group();
        return ++gate.pending >= gate.nodes_per_group;
    }
    gate.settle(false);
    return true;
}

template <typename T> static void send(T value) {
    if (std::fwrite(&value, sizeof value, 1, stdout) != 1)
        std::_Exit(34);
}

static int run(int argc, char **argv) {
    if (argc != 9)
        throw std::runtime_error(
            "expected backend-dir model pooling dim supervisor contextTokens gpuPercent threads");
    const int limit = std::stoi(argv[6]), dimension = std::stoi(argv[4]);
    const int percent = std::stoi(argv[7]), threads = std::stoi(argv[8]), pool = std::stoi(argv[3]);
    if (limit < 128 || limit > 32768 || dimension <= 0 || percent < 1 || percent > 100 || threads < 1 ||
        threads > 256 || pool < 1 || pool > 3)
        throw std::runtime_error("invalid worker parameters");
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    ControlView control(argv[5]);
    Gate gate{control, control.state};
    gate.permission();
    ggml_backend_load_all_from_path(argv[1]);
    llama_backend_init();
    ggml_backend_dev_t devices[2] = {nullptr, nullptr};
    auto mp = llama_model_default_params();
    GreenPartition partition;
    devices[0] = ggml_backend_dev_by_name("CUDA0");
    if (!devices[0])
        throw std::runtime_error("CUDA0 unavailable");
    mp.devices = devices;
    mp.n_gpu_layers = 999;
    mp.split_mode = LLAMA_SPLIT_MODE_NONE;
    auto *model = llama_model_load_from_file(argv[2], mp);
    if (!model || llama_model_n_embd_out(model) != dimension)
        throw std::runtime_error("model or output dimension");
    partition.start(percent);
    auto cp = llama_context_default_params();
    cp.n_ctx = limit;
    cp.n_batch = limit;
    cp.n_ubatch = limit;
    cp.n_seq_max = 1;
    cp.n_threads = threads;
    cp.n_threads_batch = threads;
    cp.embeddings = true;
    cp.pooling_type = static_cast<decltype(cp.pooling_type)>(pool);
    // The Qwen decoder initializes its KV buffer on the per-thread default
    // stream, which cannot be used in a green context. Keep that cache on CPU.
    cp.offload_kqv = pool != LLAMA_POOLING_TYPE_LAST;
    cp.op_offload = true;
    cp.cb_eval = checkpoint;
    cp.cb_eval_user_data = &gate;
    auto *ctx = llama_init_from_model(model, cp);
    if (!ctx)
        throw std::runtime_error("context allocation failed");
    auto *batch = llama_batch_ext_init(ctx);
    if (!batch)
        throw std::runtime_error("batch allocation failed");
    partition.watch_launches();
    partition.leave();
    gate.stream_setup = &partition;
    const auto *vocab = llama_model_get_vocab(model);
    std::vector<llama_token> ids(limit);
    std::vector<float> output(dimension);
    // llama.cpp routes decode to encode for a context without model memory.
    const auto process_type = llama_get_memory(ctx) ? LLAMA_PROCESS_TYPE_DECODE : LLAMA_PROCESS_TYPE_ENCODE;
    send<int32_t>(dimension);
    send<uint32_t>(partition.assigned);
    send<uint32_t>(partition.total);
    std::fflush(stdout);
    int32_t size;
    while (std::fread(&size, sizeof size, 1, stdin) == 1 && size != 0) {
        if (size > 100000 || size < -100000)
            throw std::runtime_error("frame too large");
        std::string input(std::abs(size), '\0');
        if (std::fread(input.data(), 1, input.size(), stdin) != input.size())
            throw std::runtime_error("incomplete frame");
        const int n = llama_tokenize(vocab, input.data(), static_cast<int>(input.size()), ids.data(), limit,
                                     true, true);
        if (size < 0) {
            send<int32_t>(std::abs(n));
            std::fflush(stdout);
            continue;
        }
        if (n <= 0 || n > limit)
            throw std::runtime_error("input exceeds token limit");
        gate.permission();
        auto mem = llama_get_memory(ctx);
        if (mem && !llama_memory_seq_rm(mem, 0, -1, -1))
            throw std::runtime_error("could not reset sequence");
        llama_batch_ext_clear(batch);
        for (int i = 0; i < n; ++i) {
            const int j = llama_batch_ext_add_token(batch, 0, ids[i]);
            if (j < 0 || !llama_batch_ext_set_pos(batch, j, &i) ||
                !llama_batch_ext_set_output_embd(batch, j, true)) {
                throw std::runtime_error("invalid token batch");
            }
        }
        gate.nodes_per_group = gate.stream_setup ? 1
                               : n > 1000        ? 24
                               : n > 640         ? 45
                               : n > 320         ? 80
                               : n > 128         ? 112
                                                 : 250;
        gate.pending = 0;
        gate.groups = 0;
        gate.active = 0;
        gate.resting = 0;
        gate.longest = 0;
        gate.rest_debt = 0;
        const uint64_t before = partition.launches.load(std::memory_order_relaxed);
        if (llama_process(ctx, process_type, batch) != 0)
            throw std::runtime_error("model evaluation failed");
        llama_synchronize(ctx);
        gate.settle(true);
        if (!gate.groups)
            throw std::runtime_error("scheduler did not call the time gate");
        partition.verify(before);
        gate.stream_setup = nullptr;
        const float *vec = llama_get_embeddings_seq(ctx, 0);
        if (!vec)
            throw std::runtime_error("pooled vector missing");
        double sum = 0;
        for (int i = 0; i < dimension; ++i)
            sum += static_cast<double>(vec[i]) * vec[i];
        if (!std::isfinite(sum) || sum <= 0)
            throw std::runtime_error("invalid embedding");
        const auto scale = 1.0 / std::sqrt(sum);
        for (int i = 0; i < dimension; ++i)
            output[i] = static_cast<float>(vec[i] * scale);
        send<int32_t>(n);
        send<int32_t>(gate.groups);
        send(gate.active);
        send(gate.resting);
        send(gate.longest);
        send<uint64_t>(partition.launches.load(std::memory_order_relaxed));
        send<uint32_t>(partition.stream_count());
        std::fwrite(output.data(), sizeof(float), dimension, stdout);
        std::fflush(stdout);
    }
    partition.stop_trace();
    llama_batch_ext_free(batch);
    llama_free(ctx);
    llama_model_free(model);
    llama_backend_free();
    partition.close();
    return 0;
}

int main(int argc, char **argv) {
    try {
        return run(argc, argv);
    } catch (const std::exception &e) {
        std::fprintf(stderr, "codeintel embedding worker: %s\n", e.what());
        return 2;
    }
}
