## install

### VS Code Marketplace

```sh
code --install-extension khimaros.mortar
```

### Open VSX

for VSCodium and compatible editors:

```sh
codium --install-extension khimaros.mortar
```

### manual

download `mortar-<version>.vsix` and `SHA256SUMS` from the assets below, verify checksums, and install:

```sh
sha256sum -c SHA256SUMS --ignore-missing
code --install-extension mortar-<version>.vsix
```

## quick start

1. start a remote or local FIM server:

```sh
llama-server --fim-qwen-30b-default --port 7860
```

2. in VS Code, click the `mortar` status bar item and pick **Run setup**.
3. enter your server URL (for example `http://localhost:7860`) and select a model from `/v1/models`.
