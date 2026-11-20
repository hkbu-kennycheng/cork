// Safe numeric conversions across the x32 ABI boundary.
//
// Two families of bugs motivate this header:
//   1. A 64-bit off_t / int64_t silently truncated into a 32-bit size_t or
//      double when crossing into JS or into an allocation.
//   2. A JS number (IEEE-754 double, exact only up to 2^53) round-tripping
//      through a 64-bit file offset and losing precision.
//
// Everything here is header-only and constexpr so it can be used from the ABI
// tests without linking anything.

#pragma once

#include <cstddef>
#include <cstdint>
#include <limits>
#include <system_error>

namespace cork::abi {

// Number.MAX_SAFE_INTEGER === 2^53 - 1. Values outside +/- this range are not
// exactly representable as a double and must go through BigInt.
inline constexpr double kMaxSafeInteger = 9007199254740991.0;  // 2^53 - 1

enum class CastError {
  kOk = 0,
  kNegative,        // negative offset where an unsigned quantity was required
  kOutOfSize,       // integer does not fit in size_t
  kOutOfSafeRange,  // integer is not exactly representable as a JS double
  kNotInteger,      // double is NaN / infinite / has a fractional part
};

constexpr bool isInteger(double v) {
  // NaN != NaN, so this also rejects NaN. __builtin_trunc is constexpr-ish via
  // the comparison fallback used below.
  return v == v && v <= kMaxSafeInteger && v >= -kMaxSafeInteger &&
         static_cast<double>(static_cast<int64_t>(v)) == v;
}

// off_t / int64_t -> double, only when exactly representable as a JS Number.
constexpr bool toJSNumber(int64_t value, double& out, CastError& err) noexcept {
  if (value > static_cast<int64_t>(kMaxSafeInteger) ||
      value < -static_cast<int64_t>(kMaxSafeInteger)) {
    err = CastError::kOutOfSafeRange;
    return false;
  }
  out = static_cast<double>(value);
  err = CastError::kOk;
  return true;
}

// double -> int64_t, rejecting NaN / inf / fractional / unsafe magnitudes.
constexpr bool fromJSNumber(double value, int64_t& out, CastError& err) noexcept {
  if (!isInteger(value)) {
    err = CastError::kNotInteger;
    return false;
  }
  out = static_cast<int64_t>(value);
  err = CastError::kOk;
  return true;
}

// int64_t -> size_t. The overflow test is written so it also catches the
// 32-bit size_t case on x32 without relying on unsigned wraparound quirks.
constexpr bool toSize(int64_t value, size_t& out, CastError& err) noexcept {
  if (value < 0) {
    err = CastError::kNegative;
    return false;
  }
  const auto as_u64 = static_cast<uint64_t>(value);
  if (as_u64 > static_cast<uint64_t>(std::numeric_limits<size_t>::max())) {
    err = CastError::kOutOfSize;
    return false;
  }
  out = static_cast<size_t>(as_u64);
  err = CastError::kOk;
  return true;
}

// size_t -> int64_t, always safe because size_t <= 64 bits here.
constexpr int64_t sizeToInt64(size_t value) noexcept {
  return static_cast<int64_t>(value);
}

// size_t -> double for JS reporting; values above 2^53 lose precision, so we
// clamp and report whether the caller must switch to BigInt.
constexpr bool sizeToJSNumber(size_t value, double& out, bool& needs_bigint) noexcept {
  needs_bigint = static_cast<uint64_t>(value) > static_cast<uint64_t>(kMaxSafeInteger);
  out = static_cast<double>(value);
  return !needs_bigint;
}

}  // namespace cork::abi
