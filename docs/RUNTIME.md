# How Wasys 0.1.0 runs x86-64 Alpine

[Try the browser terminal](https://playground.wasys.dev/) or [boot the same image with Node.js](../README.md#start-in-nodejs).

## Follow a command

Run `cat /etc/alpine-release` in the playground. The terminal sends text to the Linux serial console. Alpine's shell runs the x86-64 BusyBox applet, which reads the file from the ext4 image and prints `3.21.3`. The browser executes WebAssembly at two different layers.

1. **Linux** runs as a Wasm module. The kernel and browser host come from the [unkernel project](https://github.com/pithings/unkernel) and its experimental x86 work. Linux handles processes, memory mappings, files, pipes and system calls.
2. **User programs** on disk contain x86-64 machine code. [wafex](https://github.com/wasys-dev/wafex) uses the [FEX](https://github.com/FEX-Emu/FEX) decoder and intermediate representation to translate that code into WebAssembly at runtime. The browser installs the generated modules and executes their functions. [kwfex](https://github.com/wasys-dev/kwfex) connects this execution path to Linux memory and CPU events.

The Wasys npm entry re-exports the [versioned adapter](https://github.com/wasys-dev/unkernel). The adapter selects the runtime and loads the kernel, initramfs and translator. The playground hosts those files and the disk on its own origin. Commands execute in a worker in your tab. No remote shell is involved.

## See it in the terminal

- Run `ps` to see the shell and kernel tasks. The boot log includes the commands used to mount procfs and temporary storage.
- Run `sh -c 'exit 42'; echo $?` to observe a child exit status. Use the pipeline example to send data between processes.
- Watch **JIT installs**. Each successful module installation adds one, even when the same code is installed again. This is neither a count of unique translations nor a performance score.
- Use **Power off** to shut down Linux. The host checks that it released all installed slots and closed the compiler.

## Preview limits

The playground needs JSPI, Memory64, shared WebAssembly memory and cross-origin isolation. It uses one virtual CPU and 512 MiB of guest RAM. The runtime downloads total about 42 MiB before transfer compression. First boot also translates x86-64 code. The disk is read-only, `/tmp` is temporary and guest networking is off. The serial shell lacks job control.

The [0.1.0 release notes](https://github.com/wasys-dev/wasys/releases/tag/v0.1.0) describe known correctness issues involving address-size overrides on string instructions and some packed floating-point status flags. Use trusted programs and verify results. Development benchmarks do not characterize this release.

## Inspect the sources

The [SDK](../packages/wasys) and browser application use the MIT license. The kernel, Alpine packages and other dependencies retain their respective licenses. The [release](https://github.com/wasys-dev/wasys/releases/tag/v0.1.0) includes component sources, checksums and [revision IDs](https://github.com/wasys-dev/wasys/releases/download/v0.1.0/REVISIONS).

On Linux, run this command from the repository root with a new destination directory.

```sh
bash integration/get-runtime-sources.sh ./wasys-sources-0.1.0
```

The [script](../integration/get-runtime-sources.sh) verifies the runtime archive, both supplements and the separate Alpine source archive. It extracts the runtime and overlays the build checkers followed by the arithmetic helpers. Keep the Alpine archive for the distribution's package sources. Start with `wasys-runtime/BUILD-NOTES.md` in the destination. See also [the runtime inputs](../integration/runtime-sources.md). Source verification alone does not establish a bit-for-bit rebuild.
