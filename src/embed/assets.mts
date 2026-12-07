import { join, resolve } from 'node:path';
import { globalDir } from '../core/paths.mjs';

export const modelFile = 'embeddinggemma-2-Q8_0.gguf';
export const modelUrl = 'https://huggingface.co/ggml-org/embeddinggemma-2-GGUF/resolve/6ea3e3a309d12a4779cfda98b8c19800d2d5da71/' + modelFile;
export const build = 'b12977';
const binaries = {
    'darwin-arm64': ['macos-arm64.tar.gz', '3eca6041c3a4e1a42c56136c34b88c55f5dc52028b8947f3e688548de1d7b1c9'],
    'darwin-x64': ['macos-x64.tar.gz', '3c8fd1a9910907f13bb47481499222bad2ad47d23772347cb1c16663ace83a0f'],
    'linux-arm64': ['ubuntu-arm64.tar.gz', '529eec8ca95e3efda5bfe0adc5d9b14ea034dfeb43d6916028f75e74aa071b8d'],
    'linux-x64': ['ubuntu-x64.tar.gz', '59087e9af2e630a53bc41949c297b69a34d8c2b5aa6b60e1aa1fe11804d0a76b'],
    'win32-arm64': ['win-cpu-arm64.zip', '623c2062368a14660c16d837c6b9c71e36981f21ed0bb80e226ac631552f0782'],
    'win32-x64': ['win-cpu-x64.zip', '1c61e1b217253870cd32b1f8b066c8d9873776b30a3f26720f33468361dd78f8'],
};

export function managedAssets(platform = process.platform, arch = process.arch) {
    const target = platform + '-' + arch;
    const cache = resolve(globalDir(), 'managed-embeddings');
    const binary = binaries[target];
    return { cache, model: join(cache, modelFile),
        archive: binary && 'llama-' + build + '-bin-' + binary[0], digest: binary?.[1] };
}
