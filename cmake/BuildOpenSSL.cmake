# build_openssl(BINARY SUFFIX PIC)
#
# Downloads and builds OpenSSL from the newest release tarball
# (https://github.com/openssl/openssl/releases) as static libraries into
# ${BINARY}/deps-${SUFFIX}. Sets OPENSSL_INCLUDE_DIR_${SUFFIX},
# OPENSSL_LIBRARY_DIR_${SUFFIX}, OPENSSL_LIBRARIES_${SUFFIX} (ssl, crypto) and
# OPENSSL_PREFIX_${SUFFIX}; the ExternalProject target is openssl_${SUFFIX}.
set(OPENSSL_VERSION "4.1.0" CACHE STRING "OpenSSL release to build")
set(OPENSSL_URL "https://github.com/openssl/openssl/releases/download/openssl-${OPENSSL_VERSION}/openssl-${OPENSSL_VERSION}.tar.gz"
    CACHE STRING "OpenSSL release tarball")

macro(build_openssl BINARY SUFFIX PIC)
  include(ProcessorCount)
  ProcessorCount(_OSSL_JOBS)
  if(NOT _OSSL_JOBS)
    set(_OSSL_JOBS 1)
  endif()

  include(ExternalProject)

  message("-- Building OpenSSL ${OPENSSL_VERSION} from source (${SUFFIX}, PIC=${PIC})")

  set(OPENSSL_PREFIX_${SUFFIX} "${BINARY}/deps-${SUFFIX}")
  set(OPENSSL_INCLUDE_DIR_${SUFFIX} "${OPENSSL_PREFIX_${SUFFIX}}/include")
  set(OPENSSL_LIBRARY_DIR_${SUFFIX} "${OPENSSL_PREFIX_${SUFFIX}}/lib")
  set(OPENSSL_LIBRARIES_${SUFFIX}
      "${OPENSSL_LIBRARY_DIR_${SUFFIX}}/${CMAKE_STATIC_LIBRARY_PREFIX}ssl${CMAKE_STATIC_LIBRARY_SUFFIX}"
      "${OPENSSL_LIBRARY_DIR_${SUFFIX}}/${CMAKE_STATIC_LIBRARY_PREFIX}crypto${CMAKE_STATIC_LIBRARY_SUFFIX}")

  set(OPENSSL_CONFIGURE_FLAGS_${SUFFIX} no-shared no-tests no-docs no-apps no-dso)
  if(${PIC})
    list(APPEND OPENSSL_CONFIGURE_FLAGS_${SUFFIX} -fPIC)
  endif()
  # dietlibc: no <sys/syscall.h>-style extras, no threads library worth using,
  # no syscall() to seed from (/dev/urandom instead) and the byte order macros
  # of cmake/diet-compat.h. Not tested here: the modules' copy of this recipe
  # (qjs-modules cmake/deps/BuildOpenSSL.cmake) is what it follows.
  if(DIET OR HAVE_DIETLIBC OR CMAKE_C_COMPILER MATCHES "diet")
    list(APPEND OPENSSL_CONFIGURE_FLAGS_${SUFFIX} --with-rand-seed=devrandom no-threads no-secure-memory no-async no-ml-kem no-ml-dsa no-slh-dsa
         "-include" "${CMAKE_CURRENT_SOURCE_DIR}/cmake/diet-compat.h")
  endif()

  # Android NDK: OpenSSL's own android-* target; it wants ANDROID_NDK_ROOT, the NDK's bin directory first on PATH and no
  # CC (the compiler of the toolchain file has no --target, so a plain CC= builds host objects, "incompatible with aarch64linux")
  set(OPENSSL_CONFIGURE_TARGET_${SUFFIX} "")
  set(OPENSSL_CONFIGURE_ENV_${SUFFIX} "CC=${CMAKE_C_COMPILER}")
  if(ANDROID)
    set(_OSSL_ANDROID_TARGET_arm64-v8a android-arm64)
    set(_OSSL_ANDROID_TARGET_armeabi-v7a android-arm)
    set(_OSSL_ANDROID_TARGET_x86_64 android-x86_64)
    set(_OSSL_ANDROID_TARGET_x86 android-x86)
    set(OPENSSL_CONFIGURE_TARGET_${SUFFIX} ${_OSSL_ANDROID_TARGET_${ANDROID_ABI}})
    if(NOT OPENSSL_CONFIGURE_TARGET_${SUFFIX})
      message(FATAL_ERROR "OpenSSL: no android target for ANDROID_ABI=${ANDROID_ABI}")
    endif()
    get_filename_component(_OSSL_NDK_BIN "${CMAKE_C_COMPILER}" DIRECTORY)
    get_filename_component(_OSSL_NDK_ROOT "${_OSSL_NDK_BIN}/../../../.." ABSOLUTE)
    if(CMAKE_ANDROID_NDK)
      set(_OSSL_NDK_ROOT "${CMAKE_ANDROID_NDK}")
    endif()
    string(REGEX REPLACE "^android-" "" _OSSL_API "${ANDROID_PLATFORM}")
    if(NOT _OSSL_API MATCHES "^[0-9]+$")
      set(_OSSL_API ${CMAKE_SYSTEM_VERSION})
    endif()
    set(OPENSSL_CONFIGURE_ENV_${SUFFIX} "ANDROID_NDK_ROOT=${_OSSL_NDK_ROOT}" "PATH=${_OSSL_NDK_BIN}:$ENV{PATH}")
    list(APPEND OPENSSL_CONFIGURE_FLAGS_${SUFFIX} -D__ANDROID_API__=${_OSSL_API})
  endif()

  ExternalProject_Add(
    openssl_${SUFFIX}
    URL ${OPENSSL_URL}
    DOWNLOAD_DIR ${BINARY}/downloads-${SUFFIX}
    DOWNLOAD_EXTRACT_TIMESTAMP TRUE
    BUILD_IN_SOURCE TRUE
    CONFIGURE_COMMAND
      ${CMAKE_COMMAND} -E env ${OPENSSL_CONFIGURE_ENV_${SUFFIX}} <SOURCE_DIR>/Configure ${OPENSSL_CONFIGURE_TARGET_${SUFFIX}}
      --prefix=${OPENSSL_PREFIX_${SUFFIX}} --libdir=lib ${OPENSSL_CONFIGURE_FLAGS_${SUFFIX}}
    # --trace prints every command, -j builds in parallel, MAKEFLAGS= drops the -s of the outer CMake makefile
    BUILD_COMMAND ${CMAKE_COMMAND} -E env ${OPENSSL_CONFIGURE_ENV_${SUFFIX}} MAKEFLAGS= make -j${_OSSL_JOBS} --trace build_libs
    USES_TERMINAL_CONFIGURE TRUE
    USES_TERMINAL_BUILD TRUE
    INSTALL_COMMAND ${CMAKE_COMMAND} -E env ${OPENSSL_CONFIGURE_ENV_${SUFFIX}} make install_dev
    BUILD_BYPRODUCTS ${OPENSSL_LIBRARIES_${SUFFIX}})
endmacro()
