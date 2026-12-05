#!/usr/bin/env bash
# Build static (-mx32) third-party C/C++ libraries needed for
# -DCORK_FULLY_STATIC=ON on Linux x32 (ILP32):
#   zlib, zstd, brotli, OpenSSL 3, and ICU 78 (matching Gentoo x32's ICU 78
#   headers that libJavaScriptCore.a was compiled against).
#
# Expected to run inside the Gentoo x32 QEMU VM (or any x32 buildroot) with
# pre-fetched source tarballs in CACHE_DIR (default: /cork/deps/.cache).
set -euo pipefail

CACHE_DIR="${CACHE_DIR:-/cork/deps/.cache}"
PREFIX="${PREFIX:-/cork/build/deps/static-x32}"
WORK_DIR="${WORK_DIR:-/tmp/static-deps-x32-build}"
JOBS="${JOBS:-$(nproc)}"

ZLIB_VER="1.3.1"
ZSTD_VER="1.5.7"
BROTLI_VER="1.1.0"
OPENSSL_VER="3.4.1"
ICU_VER="78.3"

mkdir -p "${PREFIX}/lib" "${PREFIX}/include" "${WORK_DIR}"

echo "[static-deps-x32] prefix=${PREFIX} jobs=${JOBS}"

# 1. zlib
if [ ! -f "${PREFIX}/lib/libz.a" ]; then
  echo "[static-deps-x32] Building zlib ${ZLIB_VER}..."
  rm -rf "${WORK_DIR}/zlib-${ZLIB_VER}"
  tar --no-same-owner -xzf "${CACHE_DIR}/zlib-${ZLIB_VER}.tar.gz" -C "${WORK_DIR}"
  (
    cd "${WORK_DIR}/zlib-${ZLIB_VER}"
    CC="gcc" CFLAGS="-mx32 -O2" LDFLAGS="-mx32" ./configure --static --prefix="${PREFIX}"
    make -j"${JOBS}"
    make install
  )
  rm -rf "${WORK_DIR}/zlib-${ZLIB_VER}"
fi

# 2. zstd
if [ ! -f "${PREFIX}/lib/libzstd.a" ]; then
  echo "[static-deps-x32] Building zstd ${ZSTD_VER}..."
  rm -rf "${WORK_DIR}/zstd-${ZSTD_VER}"
  tar --no-same-owner -xzf "${CACHE_DIR}/zstd-${ZSTD_VER}.tar.gz" -C "${WORK_DIR}"
  (
    cd "${WORK_DIR}/zstd-${ZSTD_VER}"
    make -C lib -j"${JOBS}" libzstd.a CC="gcc -mx32" CFLAGS="-O2"
    cp lib/libzstd.a "${PREFIX}/lib/libzstd.a"
    cp lib/zstd.h lib/zstd_errors.h lib/zdict.h "${PREFIX}/include/"
  )
  rm -rf "${WORK_DIR}/zstd-${ZSTD_VER}"
fi

# 3. brotli
if [ ! -f "${PREFIX}/lib/libbrotlienc.a" ] || [ ! -f "${PREFIX}/lib/libbrotlidec.a" ] || [ ! -f "${PREFIX}/lib/libbrotlicommon.a" ]; then
  echo "[static-deps-x32] Building brotli ${BROTLI_VER}..."
  rm -rf "${WORK_DIR}/brotli-${BROTLI_VER}"
  tar --no-same-owner -xzf "${CACHE_DIR}/brotli-${BROTLI_VER}.tar.gz" -C "${WORK_DIR}"
  (
    cd "${WORK_DIR}/brotli-${BROTLI_VER}"
    cmake -S . -B build -G Ninja \
      -DCMAKE_BUILD_TYPE=Release \
      -DBUILD_SHARED_LIBS=OFF \
      -DBROTLI_DISABLE_TESTS=ON \
      -DCMAKE_INSTALL_PREFIX="${PREFIX}" \
      -DCMAKE_INSTALL_LIBDIR=lib \
      -DCMAKE_C_FLAGS="-mx32 -O2"
    cmake --build build -j"${JOBS}"
    cmake --install build
  )
  rm -rf "${WORK_DIR}/brotli-${BROTLI_VER}"
fi

# 4. OpenSSL 3
if [ ! -f "${PREFIX}/lib/libssl.a" ] || [ ! -f "${PREFIX}/lib/libcrypto.a" ]; then
  echo "[static-deps-x32] Building OpenSSL ${OPENSSL_VER}..."
  rm -rf "${WORK_DIR}/openssl-${OPENSSL_VER}"
  tar --no-same-owner -xzf "${CACHE_DIR}/openssl-${OPENSSL_VER}.tar.gz" -C "${WORK_DIR}"
  (
    cd "${WORK_DIR}/openssl-${OPENSSL_VER}"
    ./Configure linux-x32 no-shared no-tests no-docs no-dso \
      --prefix="${PREFIX}" --libdir=lib
    make -j"${JOBS}" build_libs
    make install_dev
  )
  rm -rf "${WORK_DIR}/openssl-${OPENSSL_VER}"
fi

# 5. ICU 78 (static libraries + static data archive)
if [ ! -f "${PREFIX}/lib/libicui18n.a" ] || [ ! -f "${PREFIX}/lib/libicuuc.a" ] || [ ! -f "${PREFIX}/lib/libicudata.a" ]; then
  echo "[static-deps-x32] Building ICU ${ICU_VER}..."
  rm -rf "${WORK_DIR}/icu"
  tar --no-same-owner -xzf "${CACHE_DIR}/icu4c-${ICU_VER}-sources.tgz" -C "${WORK_DIR}"
  (
    cd "${WORK_DIR}/icu/source"
    CC="gcc" CXX="g++" \
      CFLAGS="-mx32 -O2" CXXFLAGS="-mx32 -O2" LDFLAGS="-mx32" \
      ./configure \
        --prefix="${PREFIX}" \
        --libdir="${PREFIX}/lib" \
        --enable-static \
        --disable-shared \
        --disable-tests \
        --disable-samples \
        --disable-extras \
        --disable-renaming \
        --with-data-packaging=static
    make -j"${JOBS}"
    make install
  )
  rm -rf "${WORK_DIR}/icu"
fi

echo "[static-deps-x32] Ready:"
ls -lh "${PREFIX}/lib/"lib*.a
