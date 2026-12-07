# GPU-воркер локального эмбеддера

Для CPU достаточно готового `llama-server`. Этот компонент нужен для режима `"device": "cuda"` с ограничением ресурсов. Веса остаются на машине пользователя.

CPU-адаптер выдаёт внутреннему процессу отдельный временный ключ через `LLAMA_API_KEY` и перед первой генерацией проверяет, что сервер требует ключ. На Windows адаптер сверяет владельца установленного соединения с Job Object. На POSIX сервер должен поддерживать `--host` с путём Unix-сокета; сокет создаётся в приватном временном каталоге. Внешний протокол адаптера остаётся HTTP.

Воркер использует публичный C API llama.cpp, CUDA Green Contexts и CUPTI. Он привязывает вычислительные потоки к разделу SM, а родительский процесс опрашивает NVML и регулирует паузы между группами операций. CUDA-устройство 0 выбирается в пространстве устройств, видимых процессу. Для телеметрии сервис находит эту же физическую карту по адресу PCI. В режиме CUDA нужны 64-битная платформа, совместимый драйвер NVIDIA, заголовки CUDA Toolkit 13.2 и CUPTI, CUDA-сборка llama.cpp и Python 3.10+. Проверенная комбинация — Windows x64, RTX 4060 Laptop и llama.cpp b12977. [Релиз llama.cpp](https://github.com/ggml-org/llama.cpp/releases/tag/b12977) · [Документация NVIDIA](https://docs.nvidia.com/cuda/cuda-driver-api/group__CUDA__GREEN__CONTEXTS.html).

Квота SM относится к вычислению эмбеддингов. Выделение памяти под веса, буферы и KV-кэш учитывается отдельно. У профиля Qwen с last-token pooling KV-кэш размещается на CPU для совместимости с потоками Green Contexts в этой версии llama.cpp.

## Сборка с CMake

Используйте заголовки и библиотеки одной ревизии llama.cpp. Пример для установленного SDK с библиотеками разработки и доступного CUDA Toolkit.

```sh
cmake -S tools/local-embedding -B build/codeintel-embedding \
  -DCMAKE_BUILD_TYPE=Release \
  -DLLAMA_CPP_SOURCE=/path/to/llama.cpp \
  -DCMAKE_PREFIX_PATH=/path/to/llama-install
cmake --build build/codeintel-embedding --config Release
```

## Windows с готовыми DLL

Откройте **x64 Native Tools Command Prompt for Visual Studio**. Используйте CUDA-вариант бинарного архива llama.cpp и заголовки того же тега. Если в архиве есть только DLL, помощник создаст import libraries в каталоге сборки. Передайте действительные пути своей установки. В PowerShell команду можно записать одной строкой.

```bat
python tools\local-embedding\build-windows.py ^
  --llama-source C:\sdk\llama.cpp ^
  --llama-bin C:\sdk\llama-cuda ^
  --cuda-include "%CUDA_PATH%\include" ^
  --cuda-lib "%CUDA_PATH%\lib\x64\cuda.lib" ^
  --cupti-include "%CUDA_PATH%\extras\CUPTI\include" ^
  --cupti-dll C:\sdk\cupti\bin\cupti64_2026.1.1.dll ^
  --out build\codeintel-embedding
```

Укажите путь к собранному исполняемому файлу в `localEmbedding.worker`, каталог библиотек llama.cpp — в `localEmbedding.backendDir`. Загрузчику также нужны библиотеки CUDA runtime, cuBLAS и CUPTI. В Windows добавьте каталоги с этими DLL в `PATH` процесса, запускающего CodeIntel. В Linux используйте системный путь динамических библиотек либо `LD_LIBRARY_PATH`.

Запустите `codeintel embed_serve --root <project-root>`. Готовность означает, что короткий тестовый запрос прошёл проверку CUDA-потоков. При несовместимом драйвере, модели или сборке причина выводится в stderr. Для работы на CPU укажите `device: "cpu"` и перезапустите сервис. [Конфигурация и переход между моделями](../../README.md#существующие-индексы).

Регулятор и остановку дочерних процессов можно проверить без видеокарты командой `python -B -m unittest discover -s tools/local-embedding`.
