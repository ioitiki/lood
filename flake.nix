{
  description = "lood: a graphical browser written in Blood, on the Blood Browser engine";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      lib = pkgs.lib;

      # Two compilers. The window uses the newest release, for its ui library; the engine only
      # builds with the version it is pinned to. Blood checks its own bytes against its standard
      # library, so the binaries stay unpatched: an FHS wrapper gives them the loader they expect.
      bloodOf = version: hash: name:
        let
          files = pkgs.runCommand "blood-files-${version}" {
            src = pkgs.fetchurl {
              url = "https://github.com/anomalyco/blood/releases/download/v${version}/blood-${version}-linux-x86_64.tar.gz";
              inherit hash;
            };
          } "mkdir -p $out && tar -xzf $src -C $out";
        in
        pkgs.buildFHSEnv {
          inherit name;
          targetPkgs = p: [ p.git p.cacert ];
          runScript = "${files}/blood";
        };
      blood = bloodOf "0.0.27" "sha256-z47YQkt6a/KEJcNGS6n01MAFvQo8QkoU32Euzg4oh4o=" "blood";
      bloodEngine = bloodOf "0.0.21" "sha256-0E2lBSYUqDXYiouPjmpJ0aA1G9uNILBCj3HTlyR6tTw=" "blood-engine";

      # ui needs wgpu-native 29; nixpkgs has 27.
      wgpu = pkgs.stdenv.mkDerivation {
        pname = "wgpu-native-bin";
        version = "29.0.0.0";
        src = pkgs.fetchurl {
          url = "https://github.com/gfx-rs/wgpu-native/releases/download/v29.0.0.0/wgpu-linux-x86_64-release.zip";
          hash = "sha256-z2FK+A8jxjZKE/ZWnnrkynNn6/YGLj09boDiBSZGNrQ=";
        };
        sourceRoot = ".";
        nativeBuildInputs = [ pkgs.unzip pkgs.autoPatchelfHook ];
        buildInputs = [ pkgs.stdenv.cc.cc.lib ];
        # wgpu opens the Vulkan loader by name while it runs.
        appendRunpaths = [ "${pkgs.vulkan-loader}/lib" "${pkgs.libGL}/lib" ];
        dontStrip = true;
        installPhase = ''
          mkdir -p $out
          cp -r include $out/
          install -Dm755 lib/libwgpu_native.so $out/lib/libwgpu_native.so
        '';
      };

      guiLibs = with pkgs; [
        wayland libxkbcommon libxcb harfbuzz freetype fontconfig dbus vulkan-loader wgpu
      ];

      # Blood clears the include search variables and lets a package read only headers that sit,
      # as real files, beside the C compiler. So this compiler carries a merged copy of them.
      clang = pkgs.llvmPackages_19.clang-unwrapped;
      gcc = pkgs.stdenv.cc.cc;
      libc = pkgs.stdenv.cc.libc;
      cc = pkgs.runCommand "blood-cc" { } ''
        mkdir -p $out/bin $out/include $out/lib/clang
        for dir in ${lib.concatMapStringsSep " " (p: "${lib.getDev p}/include") ([ libc ] ++ guiLibs)} \
          ${lib.getDev pkgs.freetype}/include/freetype2 ${lib.getDev pkgs.harfbuzz}/include/harfbuzz \
          ${lib.getDev pkgs.dbus}/include/dbus-1.0 ${lib.getLib pkgs.dbus}/lib/dbus-1.0/include; do
          if test -d $dir; then cp -rLn --no-preserve=mode $dir/. $out/include/; fi
        done
        cp -rL --no-preserve=mode ${lib.getLib clang}/lib/clang/19 $out/lib/clang/19
        cat > $out/bin/blood-cc <<EOF
        #!${pkgs.runtimeShell}
        exec ${clang}/bin/clang -Wno-unused-command-line-argument -DUI_LINUX_HAS_WGPU=1 \
          -resource-dir=$out/lib/clang/19 -nostdlibinc -isystem $out/include \
          --gcc-install-dir=$(echo ${gcc}/lib/gcc/*/*) -B${libc}/lib -L${libc}/lib -L${gcc.lib}/lib \
          -B${pkgs.llvmPackages_19.lld}/bin -Wl,-dynamic-linker,${libc}/lib/ld-linux-x86-64.so.2 -Wl,-rpath,${gcc.lib}/lib \
          ${lib.concatMapStringsSep " " (p: "-L${lib.getLib p}/lib -Wl,-rpath,${lib.getLib p}/lib") guiLibs} \
          "\$@"
        EOF
        chmod +x $out/bin/blood-cc
      '';
    in
    {
      packages.${system} = { inherit blood bloodEngine wgpu cc; };

      devShells.${system}.default = pkgs.mkShellNoCC {
        packages = [ blood bloodEngine cc pkgs.llvmPackages_19.lld pkgs.git pkgs.grim pkgs.perl pkgs.rsync pkgs.openssh pkgs.nodejs ];
        BLOOD_CC = "${cc}/bin/blood-cc";
        BLOOD_TOOLCHAIN_AUTO = "0";
      };
    };
}
