#!/usr/bin/env bash
# =============================================================================
# Cork — Run a Gentoo x32 (ILP32) build/test script inside a QEMU system VM
#
# Most Linux distributions (including GitHub-hosted ubuntu-latest runners)
# ship kernels with CONFIG_X86_X32_DISABLED=y or without CONFIG_X86_X32_ABI,
# so x32 containers cannot execute directly on the host kernel. This script:
#   1. Locates (or downloads) an x32-capable x86_64 Linux kernel.
#   2. Exports the Gentoo x32 Docker image into a sparse ext4 rootfs image.
#   3. Builds a minimal busybox initramfs with virtio + ext4 + 9p drivers.
#   4. Boots qemu-system-x86_64 with `syscall.x32=y` (using KVM if available,
#      otherwise TCG), mounts the Cork repo via 9p at /cork, runs the guest
#      command script, and propagates its exact exit code back to the host.
#
# Usage:
#   scripts/run-x32-qemu-ci.sh <guest-script-path>
#
# Environment variables:
#   CORK_X32_IMAGE   Docker image (default: docker.io/kennycheng/gentoo-stage4:x32-systemd)
#   CORK_X32_VM_DIR  Working dir for VM images (default: /tmp/cork-x32-vm)
#   CORK_X32_MEM     VM RAM (default: 4096M)
#   CORK_X32_CPUS    VM vCPUs (default: nproc, capped at 4)
# =============================================================================
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <guest-script-path>" >&2
  exit 2
fi

GUEST_SCRIPT="$1"
[[ -f "${GUEST_SCRIPT}" ]] || { echo "ERROR: guest script not found: ${GUEST_SCRIPT}" >&2; exit 2; }

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="${CORK_X32_IMAGE:-docker.io/kennycheng/gentoo-stage4:x32-systemd}"
VM_DIR="${CORK_X32_VM_DIR:-/tmp/cork-x32-vm}"
VM_MEM="${CORK_X32_MEM:-4096M}"
HOST_CPUS="$(nproc 2>/dev/null || echo 2)"
VM_CPUS="${CORK_X32_CPUS:-$(( HOST_CPUS > 4 ? 4 : HOST_CPUS ))}"

mkdir -p "${VM_DIR}"

# ---------------------------------------------------------------------------
# 1. Locate an x32-capable x86_64 kernel + modules directory
# ---------------------------------------------------------------------------
VMLINUZ=""
MOD_DIR=""

check_kernel_x32() {
  local cfg="$1"
  [[ -r "${cfg}" ]] && grep -q "^CONFIG_X86_X32_ABI=y" "${cfg}"
}

HOST_REL="$(uname -r)"
if check_kernel_x32 "/boot/config-${HOST_REL}" && [[ -r "/boot/vmlinuz-${HOST_REL}" ]]; then
  VMLINUZ="/boot/vmlinuz-${HOST_REL}"
  MOD_DIR="/lib/modules/${HOST_REL}"
  echo "[x32-qemu] Using host kernel ${HOST_REL} (CONFIG_X86_X32_ABI=y)"
else
  # Check any installed /boot/config-*
  for cfg in /boot/config-*; do
    [[ -r "${cfg}" ]] || continue
    rel="${cfg#/boot/config-}"
    if check_kernel_x32 "${cfg}" && [[ -r "/boot/vmlinuz-${rel}" ]]; then
      VMLINUZ="/boot/vmlinuz-${rel}"
      MOD_DIR="/lib/modules/${rel}"
      echo "[x32-qemu] Using installed kernel ${rel} (CONFIG_X86_X32_ABI=y)"
      break
    fi
  done
fi

if [[ -z "${VMLINUZ}" ]]; then
  echo "[x32-qemu] Host kernel lacks CONFIG_X86_X32_ABI=y; installing linux-image-generic..."
  mkdir -p "${VM_DIR}/kernel"
  if [[ -z "$(find "${VM_DIR}/kernel/boot" -maxdepth 1 -name 'vmlinuz-*' 2>/dev/null)" ]]; then
    sudo apt-get update -qq
    KPKG="$(apt-cache depends linux-image-generic | awk '/Depends: linux-image-[0-9]/{print $2; exit}')"
    if [[ -z "${KPKG}" ]]; then
      KPKG="$(apt-cache depends linux-image-amd64 2>/dev/null | awk '/Depends: linux-image-/{print $2; exit}')"
    fi
    [[ -n "${KPKG}" ]] || { echo "ERROR: Could not find a generic x86_64 kernel package" >&2; exit 1; }
    echo "[x32-qemu] Downloading ${KPKG}..."
    ( cd "${VM_DIR}/kernel" && apt-get download "${KPKG}" && dpkg-deb -x "${KPKG}"*.deb . && rm -f "${KPKG}"*.deb )
    # Also fetch matching extra modules if Ubuntu splits virtio/9p into linux-modules-*
    MPKG="${KPKG/linux-image-/linux-modules-}"
    if apt-cache show "${MPKG}" >/dev/null 2>&1; then
      echo "[x32-qemu] Downloading ${MPKG}..."
      ( cd "${VM_DIR}/kernel" && apt-get download "${MPKG}" && dpkg-deb -x "${MPKG}"*.deb . && rm -f "${MPKG}"*.deb )
    fi
  fi
  VMLINUZ="$(find "${VM_DIR}/kernel/boot" -maxdepth 1 -name 'vmlinuz-*' | head -n 1)"
  KREL="${VMLINUZ##*/vmlinuz-}"
  MOD_DIR="${VM_DIR}/kernel/lib/modules/${KREL}"
  [[ -d "${MOD_DIR}" ]] || MOD_DIR="${VM_DIR}/kernel/usr/lib/modules/${KREL}"
  echo "[x32-qemu] Extracted kernel ${KREL} -> ${VMLINUZ}"
fi

# Make kernel readable by current user if root-only
if [[ ! -r "${VMLINUZ}" ]]; then
  sudo cp "${VMLINUZ}" "${VM_DIR}/vmlinuz"
  sudo chmod 644 "${VM_DIR}/vmlinuz"
  VMLINUZ="${VM_DIR}/vmlinuz"
fi

# ---------------------------------------------------------------------------
# 2. Build minimal busybox initramfs with virtio + ext4 + 9p modules
# ---------------------------------------------------------------------------
INITRD="${VM_DIR}/initrd.img"
if [[ ! -f "${INITRD}" ]]; then
  echo "[x32-qemu] Building busybox initramfs..."
  IR="${VM_DIR}/initramfs-root"
  rm -rf "${IR}"
  mkdir -p "${IR}"/{bin,sbin,etc,proc,sys,dev,mnt,lib/modules}
  cp "$(command -v busybox)" "${IR}/bin/busybox"
  chmod +x "${IR}/bin/busybox"
  for cmd in sh mount umount mkdir sleep switch_root insmod mknod echo cat ls sync poweroff; do
    ln -sf busybox "${IR}/bin/${cmd}"
  done

  # Copy required kernel modules (decompressing .zst/.xz/.gz if needed so busybox insmod can load them)
  NEEDED_MODS=(
    virtio_ring virtio virtio_pci_modern_dev virtio_pci_legacy_dev virtio_pci
    virtio_blk
    crc32c_generic libcrc32c crc16 mbcache jbd2 ext4
    netfs 9pnet 9pnet_virtio 9p
  )
  LOAD_LIST=()
  for m in "${NEEDED_MODS[@]}"; do
    found="$(find "${MOD_DIR}" -type f \( -name "${m}.ko" -o -name "${m}.ko.zst" -o -name "${m}.ko.xz" -o -name "${m}.ko.gz" \) 2>/dev/null | head -n 1 || true)"
    if [[ -n "${found}" ]]; then
      dst="${IR}/lib/modules/${m}.ko"
      case "${found}" in
        *.zst) zstd -d -q -c "${found}" > "${dst}" ;;
        *.xz)  xz -d -c "${found}" > "${dst}" ;;
        *.gz)  gzip -d -c "${found}" > "${dst}" ;;
        *)     cp "${found}" "${dst}" ;;
      esac
      LOAD_LIST+=("${m}.ko")
    fi
  done

  cat > "${IR}/init" <<'INIT_EOF'
#!/bin/sh
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t devtmpfs devtmpfs /dev 2>/dev/null || true
INIT_EOF
  for ko in "${LOAD_LIST[@]}"; do
    echo "insmod /lib/modules/${ko} 2>/dev/null || true" >> "${IR}/init"
  done
  cat >> "${IR}/init" <<'INIT_EOF'
for i in 1 2 3 4 5 6 7 8 9 10; do
  [ -b /dev/vda ] && break
  sleep 0.2
done
mount -t ext4 /dev/vda /mnt || {
  echo "[initramfs] ERROR: failed to mount /dev/vda"
  ls -la /dev
  poweroff -f
}
exec switch_root /mnt /sbin/vm-init
INIT_EOF
  chmod +x "${IR}/init"
  ( cd "${IR}" && find . | cpio -H newc -o --quiet | gzip -1 > "${INITRD}" )
fi

# ---------------------------------------------------------------------------
# 3. Export Gentoo x32 Docker image into sparse ext4 rootfs image
# ---------------------------------------------------------------------------
ROOTFS_IMG="${VM_DIR}/rootfs.img"
if [[ ! -f "${ROOTFS_IMG}" ]]; then
  echo "[x32-qemu] Pulling and exporting ${IMAGE} into ext4 rootfs..."
  ROOTFS_DIR="${VM_DIR}/rootfs"
  rm -rf "${ROOTFS_DIR}"
  mkdir -p "${ROOTFS_DIR}"

  docker pull -q "${IMAGE}"
  CID="$(docker create "${IMAGE}" /bin/true)"
  trap 'docker rm -f "${CID}" >/dev/null 2>&1 || true' EXIT
  # Extract as root so Gentoo file permissions/ownership are preserved cleanly.
  docker export "${CID}" | sudo tar -xf - -C "${ROOTFS_DIR}"
  docker rm -f "${CID}" >/dev/null 2>&1 || true
  trap - EXIT

  sudo mkdir -p "${ROOTFS_DIR}/cork" "${ROOTFS_DIR}/proc" "${ROOTFS_DIR}/sys" "${ROOTFS_DIR}/dev" "${ROOTFS_DIR}/tmp" "${ROOTFS_DIR}/run"
  printf 'nameserver 10.0.2.3\nnameserver 8.8.8.8\n' | sudo tee "${ROOTFS_DIR}/etc/resolv.conf" >/dev/null

  sudo tee "${ROOTFS_DIR}/sbin/vm-init" >/dev/null <<'VMINIT_EOF'
#!/bin/bash
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
mount -t proc proc /proc 2>/dev/null || true
mount -t sysfs sysfs /sys 2>/dev/null || true
mount -t devtmpfs devtmpfs /dev 2>/dev/null || true
mkdir -p /dev/pts /dev/shm /tmp /run /cork
mount -t devpts devpts /dev/pts 2>/dev/null || true
mount -t tmpfs tmpfs /dev/shm 2>/dev/null || true
chmod 1777 /tmp /dev/shm

mount -t 9p -o trans=virtio,version=9p2000.L,msize=1048576 hostshare /cork
rc=$?
if [ "$rc" -ne 0 ]; then
  echo "[vm-init] ERROR: failed to mount 9p hostshare (rc=$rc)"
  sync
  poweroff -f
fi

cd /cork
set +e
bash /cork/.x32-ci-guest.sh
rc=$?
echo "$rc" > /cork/.x32-ci-exit
sync
umount /cork 2>/dev/null || true
sync
echo "[vm-init] Guest finished with exit code $rc; powering off."
echo o > /proc/sysrq-trigger 2>/dev/null || poweroff -f
sleep 2
poweroff -f
VMINIT_EOF
  sudo chmod +x "${ROOTFS_DIR}/sbin/vm-init"

  echo "[x32-qemu] Creating sparse 16G ext4 image..."
  truncate -s 16G "${ROOTFS_IMG}"
  sudo /sbin/mke2fs -q -t ext4 -d "${ROOTFS_DIR}" -F "${ROOTFS_IMG}"
  sudo chown "$(id -u):$(id -g)" "${ROOTFS_IMG}"
  sudo rm -rf "${ROOTFS_DIR}"
fi

# ---------------------------------------------------------------------------
# 4. Copy guest script into repo root & boot QEMU
# ---------------------------------------------------------------------------
cp "${GUEST_SCRIPT}" "${REPO_ROOT}/.x32-ci-guest.sh"
chmod +x "${REPO_ROOT}/.x32-ci-guest.sh"
rm -f "${REPO_ROOT}/.x32-ci-exit"

ACCEL_ARGS=(-accel tcg -cpu max)
if [[ -r /dev/kvm && -w /dev/kvm ]]; then
  ACCEL_ARGS=(-enable-kvm -cpu host)
  echo "[x32-qemu] KVM acceleration enabled!"
else
  echo "[x32-qemu] /dev/kvm unavailable; using TCG software emulation."
fi

echo "[x32-qemu] Booting Gentoo x32 VM (${VM_CPUS} vCPUs, ${VM_MEM} RAM)..."
qemu-system-x86_64 \
  "${ACCEL_ARGS[@]}" \
  -m "${VM_MEM}" \
  -smp "${VM_CPUS}" \
  -kernel "${VMLINUZ}" \
  -initrd "${INITRD}" \
  -append "console=ttyS0 syscall.x32=y root=/dev/vda rw panic=1 quiet" \
  -drive "file=${ROOTFS_IMG},format=raw,if=virtio" \
  -virtfs "local,path=${REPO_ROOT},mount_tag=hostshare,security_model=none,id=hostshare" \
  -nographic \
  -no-reboot

if [[ ! -f "${REPO_ROOT}/.x32-ci-exit" ]]; then
  echo "[x32-qemu] ERROR: Guest VM exited without writing .x32-ci-exit" >&2
  rm -f "${REPO_ROOT}/.x32-ci-guest.sh"
  exit 1
fi

GUEST_RC="$(cat "${REPO_ROOT}/.x32-ci-exit")"
rm -f "${REPO_ROOT}/.x32-ci-guest.sh" "${REPO_ROOT}/.x32-ci-exit"
echo "[x32-qemu] Guest exit code: ${GUEST_RC}"
exit "${GUEST_RC}"
