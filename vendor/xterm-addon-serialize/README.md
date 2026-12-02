# xterm.js SerializeAddon

This directory contains the MIT-licensed ESM distribution of `@xterm/addon-serialize` 0.14.0, built from xterm.js revision `f447274f430fd22513f6adbf9862d19524471c04`. It was taken from a locally installed copy also used by the Rust edition. The upstream source-map reference was removed. `serialize.d.mts` exposes the API used by the desktop renderer.

The renderer bundles this file alongside its existing xterm.js 6 runtime. The vendor copy supports offline builds with the current workspace dependency manifest.
