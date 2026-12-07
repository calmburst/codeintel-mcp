"""Build against an official Windows llama.cpp binary archive in an x64 MSVC developer shell."""
import argparse
import re
import subprocess
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("llama-source", "llama-bin", "cuda-include", "cuda-lib", "cupti-include", "cupti-dll", "out"):
        parser.add_argument("--" + arg, required=True, type=Path)
    args = parser.parse_args()
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=True)

    def imports(dll, pattern, stem):
        listing = subprocess.check_output(["dumpbin", "/nologo", "/exports", str(dll.resolve())], text=True, errors="replace")
        symbols = re.findall(r"^\s*\d+\s+[0-9A-F]+\s+[0-9A-F]{8}\s+(" + pattern + r")\s*$", listing, re.M)
        if not symbols:
            raise RuntimeError(f"No matching exports in {dll}")
        (out / (stem + ".def")).write_text(f"LIBRARY {dll.name}\nEXPORTS\n" + "\n".join(symbols) + "\n", encoding="ascii")
        subprocess.run(["lib", "/nologo", "/machine:x64", "/def:" + stem + ".def", "/out:" + stem + ".lib"], cwd=out, check=True)

    imports(args.llama_bin / "llama.dll", r"llama_\w+", "llama")
    imports(args.llama_bin / "ggml.dll", r"ggml_backend_\w+", "ggml")
    imports(args.cupti_dll, r"cupti(?:Subscribe|Unsubscribe|EnableCallback)", "cupti")
    includes = (args.llama_source / "include", args.llama_source / "ggml/include", args.cuda_include, args.cupti_include)
    subprocess.run(["cl", "/nologo", "/std:c++17", "/O2", "/EHsc", "/MD", "/D_CRT_SECURE_NO_WARNINGS",
                    *["/I" + str(p.resolve()) for p in includes], str(Path(__file__).with_name("worker.cpp").resolve()),
                    "/link", "/NODEFAULTLIB:LIBCMT", "llama.lib", "ggml.lib", "cupti.lib", str(args.cuda_lib.resolve()),
                    "/out:codeintel-embedding-worker.exe"], cwd=out, check=True)
    print(out / "codeintel-embedding-worker.exe")


if __name__ == "__main__":
    main()
