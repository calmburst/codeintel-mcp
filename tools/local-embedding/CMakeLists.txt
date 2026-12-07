cmake_minimum_required(VERSION 3.24)
project(codeintel_embedding_worker LANGUAGES CXX)

# Only the optional CUDA worker needs these development packages. The CPU
# backend uses the published llama-server executable directly.
set(LLAMA_CPP_SOURCE "" CACHE PATH "llama.cpp source tree matching the binaries (tested b12977)")
find_path(LLAMA_INCLUDE_DIR llama.h HINTS "${LLAMA_CPP_SOURCE}/include" REQUIRED)
find_path(GGML_INCLUDE_DIR ggml.h HINTS "${LLAMA_CPP_SOURCE}/ggml/include" REQUIRED)
find_library(LLAMA_LIBRARY NAMES llama REQUIRED)
find_library(GGML_LIBRARY NAMES ggml REQUIRED)
find_package(CUDAToolkit 13.2 REQUIRED)

add_executable(codeintel-embedding-worker worker.cpp)
target_compile_features(codeintel-embedding-worker PRIVATE cxx_std_17)
target_include_directories(codeintel-embedding-worker PRIVATE "${LLAMA_INCLUDE_DIR}" "${GGML_INCLUDE_DIR}")
target_link_libraries(codeintel-embedding-worker PRIVATE "${LLAMA_LIBRARY}" "${GGML_LIBRARY}"
                      CUDA::cuda_driver CUDA::cupti)
install(TARGETS codeintel-embedding-worker RUNTIME DESTINATION bin)
