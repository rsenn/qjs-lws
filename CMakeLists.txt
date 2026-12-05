cmake_minimum_required(VERSION 3.5)
project(qjs-lws VERSION 0.9 LANGUAGES C)

#cmake_policy(SET CMP0007 OLD)

message(STATUS "${PROJECT_NAME} ${PROJECT_VERSION}")

# A musl toolchain must not pick up the host's (glibc) libraries and headers:
# search for dependencies only below CMAKE_PREFIX_PATH, and have pkg-config
# look only there too. Whatever isn't found there gets built from source.
option(FIND_ONLY_IN_PREFIX "Only search CMAKE_PREFIX_PATH for libraries, headers and packages" OFF)
if(CMAKE_C_COMPILER MATCHES "musl" OR FIND_ONLY_IN_PREFIX)
  if(CMAKE_PREFIX_PATH)
    list(APPEND CMAKE_FIND_ROOT_PATH ${CMAKE_PREFIX_PATH})
    set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY ONLY)
    set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE ONLY)
    set(CMAKE_FIND_ROOT_PATH_MODE_PACKAGE ONLY)

    set(_pc_dirs "")
    foreach(_prefix ${CMAKE_PREFIX_PATH})
      file(GLOB _multiarch RELATIVE "${_prefix}/lib" "${_prefix}/lib/*-linux-*")
      list(APPEND _pc_dirs "${_prefix}/lib/pkgconfig" "${_prefix}/share/pkgconfig")
      foreach(_dir ${_multiarch})
        list(APPEND _pc_dirs "${_prefix}/lib/${_dir}/pkgconfig")
      endforeach(_dir)
    endforeach(_prefix)
    string(REPLACE ";" ":" _pc_dirs "${_pc_dirs}")
    set(ENV{PKG_CONFIG_LIBDIR} "${_pc_dirs}")
    message(STATUS "Searching only in: ${CMAKE_PREFIX_PATH}")
  else(CMAKE_PREFIX_PATH)
    message(WARNING "FIND_ONLY_IN_PREFIX/musl: CMAKE_PREFIX_PATH is empty, searching the system as usual")
  endif(CMAKE_PREFIX_PATH)
endif()

set(DISABLE_WERROR TRUE CACHE BOOL "Disable -Werror flag")
set(EXTRA_LIBRARIES "" CACHE STRING "Extra libraries")

macro(plugin DEF NAME ENABLED)
  option(PLUGIN_${DEF} "Enable ${NAME} plugin" ${ENABLED})
  if(${PLUGIN_${DEF}})
    add_definitions(-DPLUGIN_PROTOCOL_${DEF}=1)
  endif(${PLUGIN_${DEF}})
endmacro()

# musl and dietlibc builds can't use the host's (glibc) libraries, so every
# dependency that is missing from the toolchain's own tree (/opt/musl,
# /opt/diet, or CMAKE_PREFIX_PATH) is built from source: BUILD_BROTLI,
# BUILD_OPENSSL and BUILD_LIBWEBSOCKETS default to ON for each of them.
# A value given on the command line is left alone.
set(LIBC_TREE "")
if(CMAKE_C_COMPILER MATCHES "diet")
  set(LIBC_TREE /opt/diet)
  if(CMAKE_SYSTEM_PROCESSOR MATCHES "^(i[3-6]86|x86)$")
    set(LIBC_TREE_LIBDIRS lib-i386)
  else()
    set(LIBC_TREE_LIBDIRS lib-${CMAKE_SYSTEM_PROCESSOR} lib-x86_64)
  endif()
elseif(CMAKE_C_COMPILER MATCHES "musl")
  set(LIBC_TREE /opt/musl)
  set(LIBC_TREE_LIBDIRS lib)
endif()
if(LIBC_TREE)
  if(CMAKE_PREFIX_PATH)
    set(LIBC_TREE ${CMAKE_PREFIX_PATH})
  endif()

  # libc_tree_has(<var> <header> <lib>...): all of them exist in the tree
  function(libc_tree_has VAR HEADER)
    set(found FALSE)
    foreach(root ${LIBC_TREE})
      if(EXISTS "${root}/include/${HEADER}")
        set(missing FALSE)
        foreach(lib ${ARGN})
          set(have FALSE)
          foreach(dir ${LIBC_TREE_LIBDIRS})
            if(EXISTS "${root}/${dir}/lib${lib}.a" OR EXISTS "${root}/${dir}/lib${lib}.so")
              set(have TRUE)
            endif()
          endforeach(dir)
          if(NOT have)
            set(missing TRUE)
          endif()
        endforeach(lib)
        if(NOT missing)
          set(found TRUE)
        endif()
      endif()
    endforeach(root)
    set(${VAR} ${found} PARENT_SCOPE)
  endfunction()

  libc_tree_has(LIBC_HAS_BROTLI brotli/encode.h brotlienc brotlidec brotlicommon)
  libc_tree_has(LIBC_HAS_OPENSSL openssl/ssl.h ssl crypto)
  libc_tree_has(LIBC_HAS_LWS libwebsockets.h websockets)

  foreach(dep BROTLI:HAS_BROTLI OPENSSL:HAS_OPENSSL LIBWEBSOCKETS:HAS_LWS)
    string(REPLACE ":" ";" dep ${dep})
    list(GET dep 0 name)
    list(GET dep 1 has)
    if(NOT LIBC_${has} AND NOT DEFINED CACHE{BUILD_${name}})
      message(STATUS "${LIBC_TREE}: no ${name} found, BUILD_${name}=ON")
      set(BUILD_${name} ON CACHE BOOL "build ${name} from source (no libc tree copy)")
    endif()
  endforeach(dep)
endif(LIBC_TREE)

option(BUILD_LIBWEBSOCKETS "in-tree build of libwebsockets" ON)
option(DO_TESTS "Perform tests" ON)
#option(BUILD_MINIMAL_EXAMPLES "Build minimal-examples" OFF)
option(BUILD_SHARED "Build the shared module (lws.so)" ON)
option(BUILD_STATIC "Also build a static module (lws.a) alongside the shared module" OFF)
option(DEBUG_OUTPUT "Output debug messages" OFF)
option(USE_EPOLL "Use Linux epoll(7) for lws socket polling instead of quickjs-libc os.setReadHandler/setWriteHandler" OFF)

if(USE_EPOLL)
  add_definitions(-DUSE_EPOLL)
endif(USE_EPOLL)

option(DO_TESTS "Perform tests" ON)

# protocol_deaddrop was added to libwebsockets after v4.x; the plugin
# source simply isn't there in an older vendored/system libwebsockets.
if(EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/libwebsockets/plugins/protocol_deaddrop/protocol_lws_deaddrop.c")
  set(DEADDROP_AVAILABLE ON)
else()
  set(DEADDROP_AVAILABLE OFF)
  message(WARNING "protocol_deaddrop plugin source not found (needs a newer libwebsockets) - disabling PLUGIN_DEADDROP")
endif()

plugin(DEADDROP deaddrop ${DEADDROP_AVAILABLE})
plugin(RAW_PROXY raw-proxy ON)
plugin(FULLTEXT_DEMO protocol_fulltext_demo OFF)
plugin(LWS_STATUS protocol_lws_status ON)
plugin(LWS_ACME_CLIENT acme-client OFF)
plugin(LWS_SSHD_DEMO protocol_lws_sshd_demo OFF)
plugin(DUMB_INCREMENT protocol_dumb_increment OFF)
plugin(MIRROR protocol_lws_mirror ON)
plugin(LWS_RAW_SSHD ssh-base OFF)
plugin(RAW_TEST protocol_lws_raw_test OFF)

if(DEBUG_OUTPUT)
  add_definitions(-DDEBUG_OUTPUT)
endif(DEBUG_OUTPUT)

include_directories(${CMAKE_CURRENT_BINARY_DIR}
                    ${CMAKE_CURRENT_SOURCE_DIR}/libwebsockets/lib)

include(${CMAKE_CURRENT_SOURCE_DIR}/cmake/UseMultiArch.cmake)
include(${CMAKE_CURRENT_SOURCE_DIR}/cmake/Functions.cmake)
include(${CMAKE_CURRENT_SOURCE_DIR}/cmake/Compat.cmake)
include(${CMAKE_CURRENT_SOURCE_DIR}/cmake/Checks.cmake)

if(UNIX AND NOT APPLE)
  include(GNUInstallDirs)
elseif(NOT DEFINED CMAKE_INSTALL_LIBDIR)
  set(CMAKE_INSTALL_LIBDIR ""
      CACHE PATH "Specify the output directory for libraries (default is lib)")
endif()

include(CheckFunctionExists)
include(${CMAKE_CURRENT_SOURCE_DIR}/cmake/FindQuickJS.cmake)
include(${CMAKE_CURRENT_SOURCE_DIR}/cmake/QuickJSModule.cmake)
quickjs_module_options()
include(${CMAKE_CURRENT_SOURCE_DIR}/cmake/FindSystemPrefix.cmake)

find_system_prefix()
  
if("${SYSTEM_PREFIX}" MATCHES "termux")
  set(TERMUX TRUE CACHE BOOL "Compiling under termux")
else("${SYSTEM_PREFIX}" MATCHES "termux")
  set(TERMUX FALSE CACHE BOOL "Compiling under termux")
endif("${SYSTEM_PREFIX}" MATCHES "termux")

find_resolv_conf("${SYSTEM_PREFIX}/etc/resolv.conf" "/etc/resolv.conf")

if(RESOLV_CONF AND EXISTS "${RESOLV_CONF}")
  add_definitions(-DRESOLV_CONF=\"${RESOLV_CONF}\")
endif(RESOLV_CONF AND EXISTS "${RESOLV_CONF}")

if(TERMUX)
  add_definitions(-DTERMUX)
endif(TERMUX)

if(NOT BUILD_LIBWEBSOCKETS)
  include(FindZLIB)
endif(NOT BUILD_LIBWEBSOCKETS)

find_quickjs()
configure_quickjs()

if(WIN32 OR MINGW)
  set(SOCKET_LIBRARIES mswsock ws2_32 iphlpapi)
endif(WIN32 OR MINGW)

# msvcrt printf has no %zu / %lld: use mingw's own implementation instead
if(MINGW)
  add_definitions(-D__USE_MINGW_ANSI_STDIO=1)
endif(MINGW)

compiler_flags_debug()

include(CheckTypeSize)

if(MSYS OR MINGW OR CYGWIN OR WIN32 OR WIN64)
  check_includes(winsock2.h)
  if(HAVE_WINSOCK2_H)
    set(CMAKE_EXTRA_INCLUDE_FILES winsock2.h)
    add_definitions(-DHAVE_WINSOCK2_H)
    check_type_size("struct pollfd" HAVE_STRUCT_POLLFD)
    check_type_size(WSAPOLLFD HAVE_WSAPOLLFD)
  endif()
endif()

if(NOT BUILD_LIBWEBSOCKETS)
  include(${CMAKE_CURRENT_SOURCE_DIR}/cmake/FindLibwebsockets.cmake)
  find_libwebsockets()
  include_directories(${LIBWEBSOCKETS_INCLUDE_DIR} ${OPENSSL_INCLUDE_DIR})
  link_libraries(${LIBWEBSOCKETS_LIBRARIES} ${BROTLI_LIBRARIES} ${ZLIB_LIBRARY}
                 ${OPENSSL_LIBRARIES})
endif(NOT BUILD_LIBWEBSOCKETS)

if(NOT LIBWEBSOCKETS_FOUND)
  set(BUILD_LIBWEBSOCKETS ON CACHE BOOL "build 3rdparty libwebsockets")
endif(NOT LIBWEBSOCKETS_FOUND)

if(BUILD_LIBWEBSOCKETS)
  option(WITH_HTTP2 "Use HTTP/2" ON)
  option(WITH_SSL "Use SSL" ON)
  option(WITH_MBEDTLS "Use MbedTLS replacement for OpenSSL" OFF)
  option(WITH_BROTLI "Use brotli HTTP stream compression" ON)

  set(LIBWEBSOCKETS_DEPS "")
  # lws is not strict C: with -std=cNN clang 16+ rejects the "void main"
  # snippets of lws's CHECK_C_SOURCE_COMPILES probes, every LWS_HAVE_* comes
  # out false (no pthread.h, so lws_mutex_t is unknown) and the build dies
  string(REGEX REPLACE "-std=[a-z]+[0-9]+" "" LWS_PARENT_C_FLAGS "${CMAKE_C_FLAGS}")
  set(LIBWEBSOCKETS_C_FLAGS "${LWS_PARENT_C_FLAGS} -D_GNU_SOURCE")
  if(DIET OR HAVE_DIETLIBC OR CMAKE_C_COMPILER MATCHES "diet")
    # dietlibc's <linux/types.h> is a stub (no __aligned_u64)
    string(APPEND LIBWEBSOCKETS_C_FLAGS " -include ${CMAKE_CURRENT_SOURCE_DIR}/cmake/diet-lws-compat.h")
    # the module's own sources need it too: lws headers use sockaddr_in6 etc. without
    # including <netinet/in.h> (glibc pulls it in indirectly)
    add_compile_options("SHELL:-include ${CMAKE_CURRENT_SOURCE_DIR}/cmake/diet-lws-compat.h")
  endif()

  if(WITH_MBEDTLS)
    set(WITH_SSL ON)

    option(BUILD_MBEDTLS "in-tree build of MbedTLS" OFF)

    if(NOT BUILD_MBEDTLS)
      include(${CMAKE_CURRENT_SOURCE_DIR}/cmake/FindMbedTLS.cmake)

      find_mbedtls()
    endif(NOT BUILD_MBEDTLS)

    if(NOT MBEDTLS_FOUND)
      set(BUILD_MBEDTLS ON)
    endif(NOT MBEDTLS_FOUND)

    if(BUILD_MBEDTLS)
      include(${CMAKE_CURRENT_SOURCE_DIR}/cmake/BuildMbedTLS.cmake)

      set(MBEDTLS_DEBUG OFF)
      set(MBEDTLS_SOURCE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/mbedtls")
      set(MBEDTLS_C_FLAGS "${CMAKE_C_FLAGS}")
      set(MBEDTLS_TARGET_NAME libmbedtls)

      build_mbedtls()

      list(APPEND LIBWEBSOCKETS_DEPS ${MBEDTLS_TARGET_NAME})
      set(LIBWEBSOCKETS_C_FLAGS
          "-I${MBEDTLS_INCLUDE_DIR} ${LIBWEBSOCKETS_C_FLAGS}")
    endif(BUILD_MBEDTLS)
  endif(WITH_MBEDTLS)
  if(WITH_SSL AND NOT WITH_MBEDTLS)

    if(OPENSSL_ROOT_DIR)
      list(APPEND CMAKE_PREFIX_PATH "${OPENSSL_ROOT_DIR}")
    endif(OPENSSL_ROOT_DIR)

    if(NOT OPENSSL_ROOT_DIR)
      include(FindOpenSSL)
    endif(NOT OPENSSL_ROOT_DIR)

    if(NOT OPENSSL_LIBRARY_DIR)
      if(OPENSSL_LIBRARIES)
        string(REGEX REPLACE "/lib[^/]*\\..*" "" OPENSSL_LIBRARY_DIR
                             "${OPENSSL_LIBRARIES}")
        set(OPENSSL_LIBRARY_DIR "${OPENSSL_LIBRARY_DIR}"
            CACHE FILEPATH "OpenSSL library directory")
      endif(OPENSSL_LIBRARIES)
    endif(NOT OPENSSL_LIBRARY_DIR)

    if(NOT OPENSSL_ROOT_DIR)
      if(OPENSSL_LIBRARY_DIR)
        string(REGEX REPLACE "/lib.*" "" OPENSSL_ROOT_DIR
                             "${OPENSSL_LIBRARY_DIR}")
        set(OPENSSL_ROOT_DIR "${OPENSSL_ROOT_DIR}"
            CACHE FILEPATH "OpenSSL root directory")
      endif(OPENSSL_LIBRARY_DIR)
    endif(NOT OPENSSL_ROOT_DIR)

    if(NOT OPENSSL_INCLUDE_DIR)
      set(OPENSSL_INCLUDE_DIR "${OPENSSL_ROOT_DIR}/include"
          CACHE FILEPATH "OpenSSL include directory")
    endif(NOT OPENSSL_INCLUDE_DIR)

    if(NOT OPENSSL_LIBRARIES)
      set(OPENSSL_LIBRARIES "ssl;crypto" CACHE STRING "OpenSSL libraries")
    endif(NOT OPENSSL_LIBRARIES)
  endif(WITH_SSL AND NOT WITH_MBEDTLS)

  # brotli is found or built per libwebsockets target in build_libwebsockets()
  option(BUILD_BROTLI "in-tree build of brotli" OFF)

  # Patch the vendored libwebsockets before it is built and before the
  # compat checks further down probe it; patches that don't apply cleanly
  # are skipped whole.
  include(${CMAKE_CURRENT_SOURCE_DIR}/cmake/ApplyPatches.cmake)
  apply_patches("${CMAKE_CURRENT_SOURCE_DIR}/libwebsockets"
                "${CMAKE_CURRENT_SOURCE_DIR}/patches")

  include(${CMAKE_CURRENT_SOURCE_DIR}/cmake/BuildLibwebsockets.cmake)

  include(FindZLIB)

  # libwebsockets needs -fPIC objects to go into the shared module (lws.so)
  # but not into the static one (lws.a) - when both modules are enabled,
  # build it twice, once each way, instead of forcing PIC on the static
  # build too.
  set(LWS_BUILD_TARGETS "")

  # NOTE: a lone build must NOT be named "websockets" - that string is also
  # the plain library name in LIBWEBSOCKETS_LIBRARIES (-lwebsockets), and
  # target_link_libraries() treats a bare name that also matches an
  # existing CMake target specially, which fails since the ExternalProject
  # step target isn't a linkable library type. "libwebsockets" doesn't
  # collide with that lookup, nor do the shared/static-suffixed names below.
  if(BUILD_SHARED AND BUILD_STATIC)
    build_libwebsockets(TARGET websockets_shared PIC ON)
    build_libwebsockets(TARGET websockets_static PIC OFF)
    list(APPEND LWS_BUILD_TARGETS websockets_shared websockets_static)
  elseif(BUILD_SHARED)
    build_libwebsockets(TARGET libwebsockets PIC ON)
    set(websockets_shared_LWS_INCLUDE_DIR ${libwebsockets_LWS_INCLUDE_DIR})
    set(websockets_shared_LWS_LIBRARY_DIR ${libwebsockets_LWS_LIBRARY_DIR})
    set(websockets_shared_LWS_LIBRARIES ${libwebsockets_LWS_LIBRARIES})
    list(APPEND LWS_BUILD_TARGETS libwebsockets)
  elseif(BUILD_STATIC)
    build_libwebsockets(TARGET libwebsockets PIC OFF)
    set(websockets_static_LWS_INCLUDE_DIR ${libwebsockets_LWS_INCLUDE_DIR})
    set(websockets_static_LWS_LIBRARY_DIR ${libwebsockets_LWS_LIBRARY_DIR})
    set(websockets_static_LWS_LIBRARIES ${libwebsockets_LWS_LIBRARIES})
    list(APPEND LWS_BUILD_TARGETS libwebsockets)
  endif()

  foreach(LWS_TARGET ${LWS_BUILD_TARGETS})
    if(TARGET libmbedtls)
      #ExternalProject_Add_StepDependencies(${LWS_TARGET} configure libmbedtls)
      #add_dependencies(libwebsockets libmbedtls)
    endif(TARGET libmbedtls)
  endforeach(LWS_TARGET)
else(BUILD_LIBWEBSOCKETS)
  include(${CMAKE_CURRENT_SOURCE_DIR}/cmake/FindBrotli.cmake)

  find_brotli()
  if(WIN32)
    link_libraries(crypt32 iphlpapi)
  endif(WIN32)

  # A single system libwebsockets serves both modules - no PIC/no-PIC split.
  set(websockets_shared_LWS_INCLUDE_DIR "${LIBWEBSOCKETS_INCLUDE_DIR}")
  set(websockets_shared_LWS_LIBRARY_DIR "${LIBWEBSOCKETS_LIBRARY_DIR}")
  set(websockets_shared_LWS_LIBRARIES "${LIBWEBSOCKETS_LIBRARIES}")
  set(websockets_static_LWS_INCLUDE_DIR "${LIBWEBSOCKETS_INCLUDE_DIR}")
  set(websockets_static_LWS_LIBRARY_DIR "${LIBWEBSOCKETS_LIBRARY_DIR}")
  set(websockets_static_LWS_LIBRARIES "${LIBWEBSOCKETS_LIBRARIES}")
endif(BUILD_LIBWEBSOCKETS)

if(OPENSSL_INCLUDE_DIR AND NOT OPENSSL_LIBRARY_DIR)
  string(REGEX REPLACE "/include" "/lib" OPENSSL_LIBRARY_DIR
                       "${OPENSSL_INCLUDE_DIR}")
endif()

if(OPENSSL_LIBRARIES MATCHES "/lib/.*")
  string(REGEX REPLACE "/lib/.*" "/lib" OPENSSL_LIBRARY_DIR
                       "${OPENSSL_LIBRARIES}")
endif(OPENSSL_LIBRARIES MATCHES "/lib/.*")

set(OPENSSL_LIBRARY_DIR "${OPENSSL_LIBRARY_DIR}"
    CACHE PATH "OpenSSL library directory")
if(OPENSSL_LIBRARY_DIR)
  rpath_append(CMAKE_INSTALL_RPATH "${OPENSSL_LIBRARY_DIR}")
endif(OPENSSL_LIBRARY_DIR)

if(CMAKE_INSTALL_RPATH)
  set(CMAKE_BUILD_RPATH "${CMAKE_INSTALL_RPATH}")
endif(CMAKE_INSTALL_RPATH)

check_functions(strlcpy poll)

if(HAVE_STRLCPY)
  add_definitions(-DHAVE_STRLCPY)
endif(HAVE_STRLCPY)
if(HAVE_POLL)
  add_definitions(-DHAVE_POLL)
endif(HAVE_POLL)

link_directories(${QUICKJS_LIBRARY_DIR} ${OPENSSL_LIBRARY_DIR}
                 ${MBEDTLS_LIBRARY_DIR})
include_directories(
  lib ${CMAKE_CURRENT_BINARY_DIR} ${QUICKJS_INCLUDE_DIR}
  ${LIBWEBSOCKETS_INCLUDE_DIR} ${OPENSSL_INCLUDE_DIR} ${MBEDTLS_INCLUDE_DIR})
include_directories(
  libwebsockets/lib/core
  libwebsockets/lib/core-net
  libwebsockets/lib/core-net/client
  libwebsockets/lib/cose
  libwebsockets/lib/drivers
  libwebsockets/lib/drivers/button
  libwebsockets/lib/drivers/display
  libwebsockets/lib/drivers/i2c
  libwebsockets/lib/drivers/i2c/bitbang
  libwebsockets/lib/drivers/led
  libwebsockets/lib/drivers/netdev
  libwebsockets/lib/drivers/pwm
  libwebsockets/lib/drivers/settings
  libwebsockets/lib/drivers/spi
  libwebsockets/lib/drivers/spi/bitbang
  libwebsockets/lib/event-libs
  libwebsockets/lib/event-libs/glib
  libwebsockets/lib/event-libs/libev
  libwebsockets/lib/event-libs/libevent
  libwebsockets/lib/event-libs/libuv
  libwebsockets/lib/event-libs/poll
  libwebsockets/lib/event-libs/sdevent
  libwebsockets/lib/event-libs/uloop
  libwebsockets/lib/jose
  libwebsockets/lib/jose/jwe
  libwebsockets/lib/jose/jwe/enc
  libwebsockets/lib/jose/jwk
  libwebsockets/lib/jose/jws
  libwebsockets/lib/media
  libwebsockets/lib/media/alsa
  libwebsockets/lib/media/audio
  libwebsockets/lib/media/transcode
  libwebsockets/lib/media/v4l2
  libwebsockets/lib/misc/cache-ttl
  libwebsockets/lib/misc/dht
  libwebsockets/lib/misc/dir-notify
  libwebsockets/lib/misc/dlo
  libwebsockets/lib/misc/fts
  libwebsockets/lib/misc/jrpc
  libwebsockets/lib/misc/lwsac
  libwebsockets/lib/misc/threadpool
  libwebsockets/lib/plat/freertos
  libwebsockets/lib/plat/freertos/esp32
  libwebsockets/lib/plat/freertos/esp32/drivers
  libwebsockets/lib/plat/freertos/esp32/drivers/netdev
  libwebsockets/lib/plat/optee
  libwebsockets/lib/plat/unix
  libwebsockets/lib/plat/unix/android
  libwebsockets/lib/plat/windows
  libwebsockets/win32port/win32helpers
  libwebsockets/lib/roles
  libwebsockets/lib/io
  libwebsockets/lib/io/cgi
  libwebsockets/lib/io/dbus
  libwebsockets/lib/misc
  libwebsockets/lib/sansio
  libwebsockets/lib/sansio/h1
  libwebsockets/lib/sansio/h2
  libwebsockets/lib/sansio/h3
  libwebsockets/lib/sansio/http
  libwebsockets/lib/sansio/http/client
  libwebsockets/lib/sansio/http/compression
  libwebsockets/lib/sansio/http/compression/brotli
  libwebsockets/lib/sansio/http/compression/deflate
  libwebsockets/lib/sansio/http/server
  libwebsockets/lib/sansio/mqtt
  libwebsockets/lib/sansio/mqtt/client
  libwebsockets/lib/sansio/quic
  libwebsockets/lib/sansio/raw-proxy
  libwebsockets/lib/sansio/raw-skt
  libwebsockets/lib/sansio/smtp
  libwebsockets/lib/sansio/ws
  libwebsockets/lib/sansio/ws/ext
  libwebsockets/lib/sansio/wt
  libwebsockets/lib/roles/cgi
  libwebsockets/lib/roles/dbus
  libwebsockets/lib/roles/h1
  libwebsockets/lib/roles/h2
  libwebsockets/lib/roles/h3
  libwebsockets/lib/roles/http
  libwebsockets/lib/roles/http/client
  libwebsockets/lib/roles/http/compression
  libwebsockets/lib/roles/http/compression/brotli
  libwebsockets/lib/roles/http/compression/deflate
  libwebsockets/lib/roles/http/server
  libwebsockets/lib/roles/listen
  libwebsockets/lib/roles/mqtt
  libwebsockets/lib/roles/mqtt/client
  libwebsockets/lib/roles/netlink
  libwebsockets/lib/roles/pipe
  libwebsockets/lib/roles/quic
  libwebsockets/lib/roles/raw-file
  libwebsockets/lib/roles/raw-proxy
  libwebsockets/lib/roles/raw-skt
  libwebsockets/lib/roles/ws
  libwebsockets/lib/roles/ws/ext
  libwebsockets/lib/roles/wt
  libwebsockets/lib/secure-streams
  libwebsockets/lib/secure-streams/cpp
  libwebsockets/lib/secure-streams/plugins
  libwebsockets/lib/secure-streams/plugins/ssp-h1url
  libwebsockets/lib/secure-streams/protocols
  libwebsockets/lib/secure-streams/serialized
  libwebsockets/lib/secure-streams/serialized/client
  libwebsockets/lib/secure-streams/serialized/proxy
  libwebsockets/lib/secure-streams/system
  libwebsockets/lib/secure-streams/system/auth-api.amazon.com
  libwebsockets/lib/secure-streams/system/auth-sigv4
  libwebsockets/lib/secure-streams/system/captive-portal-detect
  libwebsockets/lib/secure-streams/system/fetch-policy
  libwebsockets/lib/system/async-dns
  libwebsockets/lib/system/auth-dns
  libwebsockets/lib/system/dhcpclient
  libwebsockets/lib/system/fault-injection
  libwebsockets/lib/system/metrics
  libwebsockets/lib/system/ntpclient
  libwebsockets/lib/system/ota
  libwebsockets/lib/system/smd
  libwebsockets/lib/system/whois
  libwebsockets/lib/tls
  libwebsockets/lib/tls/bearssl
  libwebsockets/lib/tls/gnutls
  libwebsockets/lib/tls/mbedtls
  libwebsockets/lib/tls/openhitls
  libwebsockets/lib/tls/openssl
  libwebsockets/lib/tls/schannel
  libwebsockets/plugins/protocol_lws_ssh_base/include)

file(GLOB JS_BINDINGS_SOURCES iohandler.[ch] js-utils.[ch] lws*.[ch])

list(FILTER JS_BINDINGS_SOURCES EXCLUDE REGEX ".*-plugin-.*")
if(NOT USE_EPOLL)
  list(FILTER JS_BINDINGS_SOURCES EXCLUDE REGEX ".*epoll.*")
endif(NOT USE_EPOLL)

set(CMAKE_POSITION_INDEPENDENT_CODE ON)
string(ASCII 27 ESC)

function(dump_target TARGET)
  foreach(PROP BINARY_DIR BUILD_RPATH COMPILE_DEFINITIONS COMPILE_FLAGS INCLUDE_DIRECTORIES INTERFACE_LINK_DIRECTORIES INTERFACE_LINK_LIBRARIES LINK_DIRECTORIES LINK_LIBRARIES MANUALLY_ADDED_DEPENDENCIES NAME OUTPUT_NAME PCH_WARN_INVALID POSITION_INDEPENDENT_CODE SOURCE_DIR SOURCES TYPE)
    get_target_property(VALUE "${TARGET}" "${PROP}")
    if(VALUE)
      message(
        "${ESC}[1;33m${TARGET} ${ESC}[1;31m${PROP} = ${ESC}[1;36m'${VALUE}'${ESC}[0m"
      )
    endif(VALUE)
  endforeach()
endfunction()

check_includes(alloca.h)
check_library_exists(iphlpapi GetNetworkParams "" HAVE_GETNETWORKPARAMS)
check_library_exists(mincore GetAdaptersAddresses "" HAVE_GETADAPTERSADDRESSES)

if(BUILD_SHARED)
  if(WIN32)
    add_library(qjs-lws MODULE ${JS_BINDINGS_SOURCES})
  else(WIN32)
    add_library(qjs-lws SHARED ${JS_BINDINGS_SOURCES})
  endif(WIN32)

  target_include_directories(qjs-lws PRIVATE ${CMAKE_CURRENT_BINARY_DIR}/modules)
endif(BUILD_SHARED)

if(HAVE_GETNETWORKPARAMS)
  list(APPEND EXTRA_LIBRARIES iphlpapi)
endif(HAVE_GETNETWORKPARAMS)
if(HAVE_GETADAPTERSADDRESSES)
  list(APPEND EXTRA_LIBRARIES mincore)
endif(HAVE_GETADAPTERSADDRESSES)

link_libraries(${EXTRA_LIBRARIES})

if(BUILD_SHARED)
  target_link_libraries(qjs-lws ${EXTRA_LIBRARIES} ${QUICKJS_LIBRARY})

  if(BUILD_LIBWEBSOCKETS AND TARGET websockets_shared)
    add_dependencies(qjs-lws websockets_shared)
  elseif(BUILD_LIBWEBSOCKETS AND TARGET libwebsockets)
    add_dependencies(qjs-lws libwebsockets)
  endif()
endif(BUILD_SHARED)

if(OPENSSL_SSL_LIBRARY AND OPENSSL_CRYPTO_LIBRARY)
  if(NOT OPENSSL_LIBRARIES)
    set(OPENSSL_LIBRARIES "${OPENSSL_SSL_LIBRARY};${OPENSSL_CRYPTO_LIBRARY}"
        CACHE STRING "OpenSSL libraries")
  endif(NOT OPENSSL_LIBRARIES)
endif(OPENSSL_SSL_LIBRARY AND OPENSSL_CRYPTO_LIBRARY)

# bionic has no libpthread (it is in libc)
if(ANDROID)
  list(APPEND OPENSSL_LIBRARIES dl)
else(ANDROID)
  list(APPEND OPENSSL_LIBRARIES pthread dl)
endif(ANDROID)

macro(target_link TARGET)
  # only when libwebsockets itself was built against it: probing the host would
  # link a foreign (glibc) libgnutls into a musl module
  if(USE_GNUTLS)
    find_package(GnuTLS QUIET)
  endif(USE_GNUTLS)
  if(USE_GNUTLS AND GNUTLS_FOUND)
    set(GNUTLS_LINK_LIBS ${GNUTLS_LIBRARIES})
  else()
    set(GNUTLS_LINK_LIBS "")
  endif()

  set(VNAME ${ARGN})
  get_target_property(TARGET_TYPE ${TARGET} TYPE)
  if(TARGET_TYPE STREQUAL "STATIC_LIBRARY")
    # Namespaced so a downstream project linking several modules' archives
    # together can't have one collide with a same-named wrapped library
    # (e.g. an `lws` binding against a vendored `liblws.a`) on the linker
    # command line - the .so stays bare since that name doubles as the
    # dlopen()/module-registry key a script imports by.
    set(OUTPUT_NAME "quickjs-${VNAME}")
  else()
    set(OUTPUT_NAME "${VNAME}")
  endif()
  target_include_directories(${TARGET} PRIVATE ${LIBWEBSOCKETS_INCLUDE_DIR})
  # the installed module must find libquickjs and zlib on its own, and must not
  # point back into the build tree
  set(_install_rpath ${CMAKE_INSTALL_RPATH})
  string(REPLACE ":" ";" _install_rpath "${_install_rpath}")
  foreach(_lib "${QUICKJS_LIBRARY}" "${ZLIB_LIBRARY}")
    if(_lib AND IS_ABSOLUTE "${_lib}")
      get_filename_component(_dir "${_lib}" DIRECTORY)
      list(APPEND _install_rpath "${_dir}")
    endif()
  endforeach(_lib)
  list(FILTER _install_rpath EXCLUDE REGEX "^${CMAKE_BINARY_DIR}")
  list(REMOVE_DUPLICATES _install_rpath)
  string(REPLACE ";" ":" _install_rpath "${_install_rpath}")

  set_target_properties(
    ${TARGET}
    PROPERTIES
      INSTALL_RPATH "${_install_rpath}"
      BUILD_RPATH "${CMAKE_BUILD_RPATH}"
      COMPILE_FLAGS "-fvisibility=hidden"
      LINK_DIRECTORIES
      "${LIBWEBSOCKETS_LIBRARY_DIR};${OPENSSL_LIBRARY_DIR};${MBEDTLS_LIBRARY_DIR}"
      INTERFACE_LINK_DIRECTORIES
      "${LIBWEBSOCKETS_LIBRARY_DIR};${OPENSSL_LIBRARY_DIR};${MBEDTLS_LIBRARY_DIR}"
      PREFIX "")

  if(OUTPUT_NAME)
    set_target_properties(${TARGET} PROPERTIES OUTPUT_NAME "${OUTPUT_NAME}")
  endif(OUTPUT_NAME)
  # a parent project may force -std=c99, which hides siginfo_t, alloca() and friends
  target_compile_definitions(${TARGET} PRIVATE -D_GNU_SOURCE)
  # no JS_SHARED_LIBRARY on the archive: its entry point is js_init_module_${VNAME}, so
  # several static modules can be linked into one executable
  if(TARGET_TYPE STREQUAL "STATIC_LIBRARY")
    target_compile_definitions(${TARGET} PRIVATE -DJS_BINDINGS_INIT_MODULE=1)
  else()
    target_compile_definitions(${TARGET} PRIVATE -DJS_SHARED_LIBRARY=1
                                                 -DJS_BINDINGS_INIT_MODULE=1)
  endif()

  if(EXISTS "${LIBWEBSOCKETS_LIBRARY_DIR}")
    target_link_directories(${TARGET} PUBLIC ${LIBWEBSOCKETS_LIBRARY_DIR})
  endif(EXISTS "${LIBWEBSOCKETS_LIBRARY_DIR}")

  target_link_directories(${TARGET} PUBLIC ${QUICKJS_LIBRARY_DIR}
                          ${LIBWEBSOCKETS_LIBRARY_DIR})

  target_link_libraries(
    ${TARGET} ${LIBWEBSOCKETS_LIBRARIES} ${MBEDTLS_LIBRARIES}
    ${OPENSSL_LIBRARIES} ${GNUTLS_LINK_LIBS} ${EXTRA_LIBRARIES} ${SOCKET_LIBRARIES}
    ${BROTLI_LIBRARIES} ${ZLIB_LIBRARY})

  # A static archive doesn't carry its own transitive link dependencies -
  # anything statically linking quickjs-${VNAME}.a back in needs to supply
  # these libraries/flags itself. Write a same-named sidecar next to the
  # .a (quickjs-${VNAME}.a -> quickjs-${VNAME}.cmake) that a *different*
  # top-level project's CMakeLists.txt can include() to pick them back up -
  # see quickjs-native-bindings skill, section 21, for the convention this
  # follows (QUICKJS_<UNAME>_LIBRARIES/LINK_FLAGS, reference: qjs-ffi).
  if(TARGET_TYPE STREQUAL "STATIC_LIBRARY" AND VNAME)
    hide_static_symbols(${TARGET} js_init_module_${VNAME})

    string(TOUPPER "${VNAME}" UNAME)
    string(REPLACE "-" "_" UNAME "${UNAME}")

    set(QUICKJS_${UNAME}_LIBRARIES
        ${LIBWEBSOCKETS_LIBRARIES} ${MBEDTLS_LIBRARIES} ${OPENSSL_LIBRARIES}
        ${GNUTLS_LINK_LIBS} ${EXTRA_LIBRARIES} ${SOCKET_LIBRARIES}
        ${BROTLI_LIBRARIES} ${ZLIB_LIBRARY} ${QUICKJS_LIBRARY})
    if(QUICKJS_${UNAME}_LIBRARIES)
      list(REMOVE_DUPLICATES QUICKJS_${UNAME}_LIBRARIES)
    endif(QUICKJS_${UNAME}_LIBRARIES)

    # In-tree/system library directories a bare -lwebsockets etc. above
    # needs -L for, folded into LINK_FLAGS rather than a separate variable.
    set(QUICKJS_${UNAME}_LINK_DIRS
        ${LIBWEBSOCKETS_LIBRARY_DIR} ${OPENSSL_LIBRARY_DIR}
        ${MBEDTLS_LIBRARY_DIR} ${QUICKJS_LIBRARY_DIR})
    if(QUICKJS_${UNAME}_LINK_DIRS)
      list(REMOVE_DUPLICATES QUICKJS_${UNAME}_LINK_DIRS)
    endif(QUICKJS_${UNAME}_LINK_DIRS)
    set(QUICKJS_${UNAME}_LINK_FLAGS "")
    foreach(LINK_DIR ${QUICKJS_${UNAME}_LINK_DIRS})
      if(LINK_DIR)
        set(QUICKJS_${UNAME}_LINK_FLAGS "${QUICKJS_${UNAME}_LINK_FLAGS} -L${LINK_DIR}")
      endif(LINK_DIR)
    endforeach(LINK_DIR)
    string(STRIP "${QUICKJS_${UNAME}_LINK_FLAGS}" QUICKJS_${UNAME}_LINK_FLAGS)

    # quickjs-<name>.module.cmake: <name>_MODULE_LIBRARY/_LIBRARIES/_LINK_FLAGS/_MODULE,
    # the same file make_module() writes, for a consumer such as qjsm.
    set(_module_cmake_lib_file "${CMAKE_CURRENT_BINARY_DIR}/${OUTPUT_NAME}${CMAKE_STATIC_LIBRARY_SUFFIX}")
    file(
      WRITE "${CMAKE_CURRENT_BINARY_DIR}/${OUTPUT_NAME}.module.cmake"
      "# Auto-generated by target_link(${TARGET}) -- do not edit, will be overwritten.\n"
      "set(${VNAME}_MODULE_LIBRARY \"${_module_cmake_lib_file}\")\n"
      "set(${VNAME}_MODULE_LIBRARIES \"${QUICKJS_${UNAME}_LIBRARIES}\")\n"
      "set(${VNAME}_MODULE_LINK_FLAGS \"${QUICKJS_${UNAME}_LINK_FLAGS}\")\n"
      "set(${VNAME}_MODULE \"\${${VNAME}_MODULE_LIBRARY};\${${VNAME}_MODULE_LIBRARIES}\")\n")
  endif()
endmacro()

if(BUILD_SHARED)
  set(LIBWEBSOCKETS_INCLUDE_DIR "${websockets_shared_LWS_INCLUDE_DIR}")
  set(LIBWEBSOCKETS_LIBRARY_DIR "${websockets_shared_LWS_LIBRARY_DIR}")
  set(LIBWEBSOCKETS_LIBRARIES "${websockets_shared_LWS_LIBRARIES}")
  target_link(qjs-lws lws)
endif(BUILD_SHARED)

if(BUILD_STATIC)
  add_library(qjs-lws-static STATIC ${JS_BINDINGS_SOURCES})
  target_include_directories(qjs-lws-static PRIVATE ${CMAKE_CURRENT_BINARY_DIR}/modules)
  target_link_libraries(qjs-lws-static ${EXTRA_LIBRARIES} ${QUICKJS_LIBRARY})

  if(BUILD_LIBWEBSOCKETS AND TARGET websockets_static)
    add_dependencies(qjs-lws-static websockets_static)
  elseif(BUILD_LIBWEBSOCKETS AND TARGET libwebsockets)
    add_dependencies(qjs-lws-static libwebsockets)
  endif()

  set(LIBWEBSOCKETS_INCLUDE_DIR "${websockets_static_LWS_INCLUDE_DIR}")
  set(LIBWEBSOCKETS_LIBRARY_DIR "${websockets_static_LWS_LIBRARY_DIR}")
  set(LIBWEBSOCKETS_LIBRARIES "${websockets_static_LWS_LIBRARIES}")
  target_link(qjs-lws-static lws)
endif(BUILD_STATIC)

include(CheckLibraryExists)

#message(VERBOSE "OPENSSL_LIBRARIES: ${OPENSSL_LIBRARIES}")
set(CMAKE_REQUIRED_LIBRARIES "${OPENSSL_LIBRARIES}")
list(POP_FRONT CMAKE_REQUIRED_LIBRARIES OPENSSL_LIBRARY)
#message(VERBOSE "CMAKE_REQUIRED_LIBRARIES: ${CMAKE_REQUIRED_LIBRARIES}")
set(CMAKE_REQUIRED_LINK_DIRECTORIES "${OPENSSL_LIBRARY_DIR}")
#message(VERBOSE "CMAKE_REQUIRED_LINK_DIRECTORIES: ${CMAKE_REQUIRED_LINK_DIRECTORIES}")

if(NOT HAVE_X509_self_signed)
  unset(HAVE_X509_self_signed)
endif(NOT HAVE_X509_self_signed)
check_function_exists(X509_self_signed HAVE_X509_self_signed)
if(NOT HAVE_X509_self_signed)
  list(POP_FRONT CMAKE_REQUIRED_LIBRARIES CRYPTO_LIBRARY)
  #message(VERBOSE "CRYPTO_LIBRARY: ${CRYPTO_LIBRARY}")
  check_library_exists("${CRYPTO_LIBRARY}" X509_self_signed
                       "${OPENSSL_LIBRARY_DIR}" HAVE_X509_self_signed2)
endif(NOT HAVE_X509_self_signed)

unset(CMAKE_REQUIRED_LIBRARIES)
unset(CMAKE_REQUIRED_LINK_DIRECTORIES)

# Some JS API surface depends on libwebsockets functions/constants that
# only exist in newer libwebsockets (or, for the txn-queue introspection
# functions, only in this project's own patched libwebsockets fork). Probe
# for each individually so qjs-lws keeps building - with reduced JS API
# surface - against an older or unpatched libwebsockets, instead of just
# failing to compile.
include(CheckCSourceCompiles)

# An in-tree libwebsockets is only built at build time, after this runs, so
# there is no library or generated lws_config.h to link/compile a probe
# against yet - and a failed probe stays cached as failed.  Look the symbol
# up in the (already patched) vendored public headers instead.
if(BUILD_LIBWEBSOCKETS)
  file(GLOB LWS_PUBLIC_HEADERS
       "${CMAKE_CURRENT_SOURCE_DIR}/libwebsockets/include/libwebsockets/*.h")
  set(LWS_PUBLIC_API "")
  foreach(HEADER ${LWS_PUBLIC_HEADERS})
    file(READ "${HEADER}" HEADER_TEXT)
    string(APPEND LWS_PUBLIC_API "${HEADER_TEXT}\n")
  endforeach(HEADER)
endif(BUILD_LIBWEBSOCKETS)

macro(check_lws_symbol NAME VAR)
  if(LWS_PUBLIC_API MATCHES "(^|[^A-Za-z0-9_])${NAME}([^A-Za-z0-9_]|$)")
    set(${VAR} TRUE CACHE INTERNAL "libwebsockets has ${NAME}")
  else()
    set(${VAR} FALSE CACHE INTERNAL "libwebsockets has ${NAME}")
  endif()
  if(${VAR})
    add_definitions(-D${VAR})
  endif(${VAR})
endmacro()

macro(check_lws_function FUNC VAR)
  if(BUILD_LIBWEBSOCKETS)
    check_lws_symbol(${FUNC} ${VAR})
  else()
    set(CMAKE_REQUIRED_LIBRARIES
        "${LIBWEBSOCKETS_LIBRARIES};${MBEDTLS_LIBRARIES};${OPENSSL_LIBRARIES};${BROTLI_LIBRARIES};${ZLIB_LIBRARY}")
    list(POP_FRONT CMAKE_REQUIRED_LIBRARIES LIBWEBSOCKETS_LIBRARY)
    set(CMAKE_REQUIRED_LINK_DIRECTORIES
        "${LIBWEBSOCKETS_LIBRARY_DIR};${OPENSSL_LIBRARY_DIR};${MBEDTLS_LIBRARY_DIR};${BROTLI_LIBRARY_DIR}")
    check_library_exists("${LIBWEBSOCKETS_LIBRARY}" ${FUNC}
                         "${LIBWEBSOCKETS_LIBRARY_DIR}" ${VAR})
    unset(CMAKE_REQUIRED_LIBRARIES)
    unset(CMAKE_REQUIRED_LINK_DIRECTORIES)
    if(${VAR})
      add_definitions(-D${VAR})
    endif(${VAR})
  endif()
endmacro()

macro(check_lws_constant EXPR VAR)
  if(BUILD_LIBWEBSOCKETS)
    check_lws_symbol(${EXPR} ${VAR})
  else()
    set(CMAKE_REQUIRED_INCLUDES
        "${LIBWEBSOCKETS_INCLUDE_DIR};${CMAKE_CURRENT_SOURCE_DIR}/libwebsockets/include;${OPENSSL_INCLUDE_DIR};${MBEDTLS_INCLUDE_DIR}")
    set(CMAKE_REQUIRED_DEFINITIONS "-D_GNU_SOURCE")
    check_c_source_compiles(
      "#include <libwebsockets.h>\nint main(void) { return (int)(${EXPR}); }\n"
      ${VAR})
    unset(CMAKE_REQUIRED_INCLUDES)
    unset(CMAKE_REQUIRED_DEFINITIONS)
    if(${VAR})
      add_definitions(-D${VAR})
    endif(${VAR})
  endif()
endmacro()

# lws_parse_uri_create() only exists since libwebsockets v5.x; older v4.x
# only has the deprecated lws_parse_uri().
check_lws_function(lws_parse_uri_create HAVE_LWS_PARSE_URI_CREATE)

check_lws_function(lws_sa46_is_ipv4_mapped HAVE_LWS_SA46_IS_IPV4_MAPPED)
check_lws_function(lws_finalize_write_http_header_flags
                   HAVE_LWS_FINALIZE_WRITE_HTTP_HEADER_FLAGS)
check_lws_function(lws_x509_create_cert HAVE_LWS_X509_CREATE_CERT)
check_lws_function(lws_x509_cert_fingerprint HAVE_LWS_X509_CERT_FINGERPRINT)

# Transaction-queue introspection is a patch specific to this project's own
# libwebsockets fork (see libwebsockets/ commit "Add transaction queue
# introspection, SA46 pending UDP support, and ACME SNI cert keygen
# patches") - it's absent from both stock v4.x and stock v5.x.
check_lws_function(lws_get_txn_queue_leader HAVE_LWS_GET_TXN_QUEUE_LEADER)
check_lws_function(lws_wsi_is_txn_queue_leader HAVE_LWS_WSI_IS_TXN_QUEUE_LEADER)
check_lws_function(lws_get_txn_queue_depth HAVE_LWS_GET_TXN_QUEUE_DEPTH)
if(HAVE_LWS_GET_TXN_QUEUE_LEADER AND HAVE_LWS_WSI_IS_TXN_QUEUE_LEADER AND HAVE_LWS_GET_TXN_QUEUE_DEPTH)
  set(HAVE_LWS_TXN_QUEUE_INTROSPECTION ON)
  add_definitions(-DHAVE_LWS_TXN_QUEUE_INTROSPECTION)
endif()

check_lws_constant(LWS_WRITE_QUIC_DATAGRAM HAVE_LWS_WRITE_QUIC_DATAGRAM)
check_lws_constant(LWS_ADNS_RECORD_SOA HAVE_LWS_ADNS_RECORD_SOA)
check_lws_constant(LWS_ADNS_RECORD_TXT HAVE_LWS_ADNS_RECORD_TXT)
check_lws_constant(LWS_TLS_CERT_INFO_DER_SPKI HAVE_LWS_TLS_CERT_INFO_DER_SPKI)

set(LWS_COMPAT_MISSING "")
foreach(
  FEATURE
  HAVE_LWS_PARSE_URI_CREATE
  HAVE_LWS_SA46_IS_IPV4_MAPPED
  HAVE_LWS_FINALIZE_WRITE_HTTP_HEADER_FLAGS
  HAVE_LWS_X509_CREATE_CERT
  HAVE_LWS_X509_CERT_FINGERPRINT
  HAVE_LWS_TXN_QUEUE_INTROSPECTION
  HAVE_LWS_WRITE_QUIC_DATAGRAM
  HAVE_LWS_ADNS_RECORD_SOA
  HAVE_LWS_ADNS_RECORD_TXT
  HAVE_LWS_TLS_CERT_INFO_DER_SPKI)
  if(NOT ${FEATURE})
    list(APPEND LWS_COMPAT_MISSING "${FEATURE}")
  endif(NOT ${FEATURE})
endforeach(FEATURE)

if(LWS_COMPAT_MISSING)
  string(REPLACE "HAVE_LWS_" "" LWS_COMPAT_MISSING_NAMES "${LWS_COMPAT_MISSING}")
  string(TOLOWER "${LWS_COMPAT_MISSING_NAMES}" LWS_COMPAT_MISSING_NAMES)
  string(REPLACE ";" "\n    " LWS_COMPAT_MISSING_NAMES "${LWS_COMPAT_MISSING_NAMES}")
  message(WARNING "libwebsockets is missing features, the matching JS API "
                  "is degraded or unavailable (upgrade for full "
                  "functionality):\n    ${LWS_COMPAT_MISSING_NAMES}")
endif(LWS_COMPAT_MISSING)

display_paths(LWS_LIBRARIES_STR ${LIBWEBSOCKETS_LIBRARIES})
display_paths(LWS_LIBRARY_DIR_STR "${LIBWEBSOCKETS_LIBRARY_DIR}")
display_paths(LWS_INCLUDE_DIR_STR "${LIBWEBSOCKETS_INCLUDE_DIR}")
display_paths(OPENSSL_LIBRARY_DIR_STR "${OPENSSL_LIBRARY_DIR}")
display_paths(OPENSSL_INCLUDE_DIR_STR "${OPENSSL_INCLUDE_DIR}")
message_table("libwebsockets"
  "library dir" "${LWS_LIBRARY_DIR_STR}"
  "include dir" "${LWS_INCLUDE_DIR_STR}"
  "libraries" "${LWS_LIBRARIES_STR}")
message_table("OpenSSL"
  "library dir" "${OPENSSL_LIBRARY_DIR_STR}"
  "include dir" "${OPENSSL_INCLUDE_DIR_STR}"
  "ssl" "${OPENSSL_SSL_LIBRARY}"
  "crypto" "${OPENSSL_CRYPTO_LIBRARY}")
if(MBEDTLS_LIBRARIES)
display_paths(MBEDTLS_LIBRARY_DIR_STR "${MBEDTLS_LIBRARY_DIR}")
display_paths(MBEDTLS_INCLUDE_DIR_STR "${MBEDTLS_INCLUDE_DIR}")
message_table("MbedTLS"
  "library dir" "${MBEDTLS_LIBRARY_DIR_STR}"
  "include dir" "${MBEDTLS_INCLUDE_DIR_STR}"
  "libraries" "${MBEDTLS_LIBRARIES}")
endif(MBEDTLS_LIBRARIES)

if(NOT QUICKJS_C_MODULE_DIR)
  set(QUICKJS_C_MODULE_DIR
      "${CMAKE_INSTALL_PREFIX}/${CMAKE_INSTALL_LIBDIR}/quickjs")
endif(NOT QUICKJS_C_MODULE_DIR)

if(BUILD_SHARED)
  install(TARGETS qjs-lws DESTINATION "${QUICKJS_C_MODULE_DIR}"
          PERMISSIONS OWNER_EXECUTE OWNER_WRITE OWNER_READ GROUP_EXECUTE
                      GROUP_READ WORLD_READ WORLD_EXECUTE)
endif(BUILD_SHARED)

file(GLOB JS_LIB_FILES lib/*.js)
install(FILES ${JS_LIB_FILES} DESTINATION "${QUICKJS_JS_MODULE_DIR}")

file(GLOB JS_LIB_FETCH_FILES lib/lws/*.js)
install(FILES ${JS_LIB_FETCH_FILES} DESTINATION "${QUICKJS_JS_MODULE_DIR}/lws")

if(NOT CMAKE_INSTALL_BINDIR)
  set(CMAKE_INSTALL_BINDIR "bin")
endif(NOT CMAKE_INSTALL_BINDIR)

install(PROGRAMS examples/ollama-repl/repl.js
        DESTINATION "${CMAKE_INSTALL_BINDIR}"
        RENAME ollama-repl)
install(PROGRAMS examples/ollama-repl/ctl.js
        DESTINATION "${CMAKE_INSTALL_BINDIR}"
        RENAME ollama-repl-ctl)

set(SRC_JS "${CMAKE_CURRENT_SOURCE_DIR}/examples/search.js")
set(BIN_JS "${CMAKE_CURRENT_BINARY_DIR}/search.js")

# Define a build-time command that triggers only when the source is newer than the binary
add_custom_command(
    OUTPUT "${BIN_JS}"
    DEPENDS "${SRC_JS}"
    COMMAND ${CMAKE_COMMAND} -DSRC="${SRC_JS}" -DBIN="${BIN_JS}" -P "${CMAKE_CURRENT_SOURCE_DIR}/cmake/subst-import.cmake"
    COMMENT "Transforming search.js for installation"
)

# Ensure the target/install step depends on the generated file
add_custom_target(generate_search_js ALL DEPENDS "${BIN_JS}")

set(SRC_CHAT_BRIDGE_JS "${CMAKE_CURRENT_SOURCE_DIR}/examples/chat-bridge/chat-bridge.js")
set(BIN_CHAT_BRIDGE_JS "${CMAKE_CURRENT_BINARY_DIR}/chat-bridge.js")

add_custom_command(
    OUTPUT "${BIN_CHAT_BRIDGE_JS}"
    DEPENDS "${SRC_CHAT_BRIDGE_JS}"
    COMMAND ${CMAKE_COMMAND} -DSRC="${SRC_CHAT_BRIDGE_JS}" -DBIN="${BIN_CHAT_BRIDGE_JS}" -P "${CMAKE_CURRENT_SOURCE_DIR}/cmake/subst-lib-imports.cmake"
    COMMENT "Transforming chat-bridge.js for installation"
)

add_custom_target(generate_chat_bridge_js ALL DEPENDS "${BIN_CHAT_BRIDGE_JS}")

# examples/ollama-repl/lib/*.js import the project's own lib/lws/*.js by a
# relative, in-repo path (../../../lib/lws/...) that only resolves next to
# this source tree - once installed, lib/ goes dir-less ('file.js') and
# lib/lws/ goes under 'lws/' (see the JS_LIB_FILES/JS_LIB_FETCH_FILES
# install() rules above), so the copies installed alongside the ollama-repl
# executable need those two import paths rewritten to match. For now these
# land in bin/lib/ (next to the renamed entry script above, which imports
# them as './lib/*.js') rather than merged into QUICKJS_JS_MODULE_DIR -
# they're example-specific, not general-purpose library modules.
set(OLLAMA_REPL_LIB_BUILD_DIR "${CMAKE_CURRENT_BINARY_DIR}/ollama-repl-lib")
# Wiped and regenerated every configure - otherwise a source file renamed or
# removed from examples/ollama-repl/lib/ (e.g. glob.js -> match.js) leaves
# its stale rewritten copy behind here, and the *.js glob two steps down
# installs it right alongside the real one (confirmed directly: both
# glob.js and match.js ended up in bin/lib/ after that exact rename).
file(REMOVE_RECURSE "${OLLAMA_REPL_LIB_BUILD_DIR}")
file(MAKE_DIRECTORY "${OLLAMA_REPL_LIB_BUILD_DIR}")

# CONFIGURE_DEPENDS picks up a new lib file at the next build, and the files
# themselves are configure dependencies: the rewritten copies below are made
# at configure time, so without this an edited or added lib/*.js stayed
# missing or stale in bin/lib/ until someone re-ran cmake by hand.
# lib/ has subdirectories (clients/, gateway/, ... see examples/ollama-repl/doc/
# ARCHITECTURE.md "Layout of lib/"): the copies keep their place, and the
# in-repo prefix is stripped whatever its depth (../../../lib/ from lib/x.js,
# ../../../../lib/ from lib/gateway/x.js).
set(OLLAMA_REPL_LIB_DIR "${CMAKE_CURRENT_SOURCE_DIR}/examples/ollama-repl/lib")
file(GLOB_RECURSE OLLAMA_REPL_LIB_FILES CONFIGURE_DEPENDS "${OLLAMA_REPL_LIB_DIR}/*.js")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS ${OLLAMA_REPL_LIB_FILES})
foreach(OLLAMA_REPL_LIB_FILE ${OLLAMA_REPL_LIB_FILES})
  file(RELATIVE_PATH OLLAMA_REPL_LIB_FILE_REL "${OLLAMA_REPL_LIB_DIR}" "${OLLAMA_REPL_LIB_FILE}")
  file(READ "${OLLAMA_REPL_LIB_FILE}" OLLAMA_REPL_LIB_FILE_CONTENTS)
  string(REGEX REPLACE "(\\.\\./)+lib/lws/" "lws/" OLLAMA_REPL_LIB_FILE_CONTENTS
                       "${OLLAMA_REPL_LIB_FILE_CONTENTS}")
  string(REGEX REPLACE "(\\.\\./)+lib/" "" OLLAMA_REPL_LIB_FILE_CONTENTS
                       "${OLLAMA_REPL_LIB_FILE_CONTENTS}")
  file(WRITE "${OLLAMA_REPL_LIB_BUILD_DIR}/${OLLAMA_REPL_LIB_FILE_REL}"
             "${OLLAMA_REPL_LIB_FILE_CONTENTS}")
endforeach(OLLAMA_REPL_LIB_FILE)

install(DIRECTORY "${OLLAMA_REPL_LIB_BUILD_DIR}/"
        DESTINATION "${CMAKE_INSTALL_BINDIR}/lib"
        FILES_MATCHING PATTERN "*.js")

# Installed last: BIN_JS and BIN_CHAT_BRIDGE_JS are build-time generated files (see
# generate_search_js and generate_chat_bridge_js above), not a source file. If it's ever missing at
# install time (e.g. `cmake --install` run without a prior build), CMake's
# install script aborts on this file INSTALL - placing this rule last
# ensures that failure can't also skip installing everything above it.
install(PROGRAMS "${BIN_JS}"
        DESTINATION "${CMAKE_INSTALL_BINDIR}"
        RENAME search)
# chat-bridge imports './tool-calls.js', './history.js' and './chat-name.js'
# (no imports of their own), which resolve next to the installed entry script, so they go
# in bin/ as well.
install(FILES examples/chat-bridge/tool-calls.js examples/chat-bridge/history.js examples/chat-bridge/chat-name.js
        DESTINATION "${CMAKE_INSTALL_BINDIR}")
install(PROGRAMS "${BIN_CHAT_BRIDGE_JS}"
        DESTINATION "${CMAKE_INSTALL_BINDIR}"
        RENAME chat-bridge)

file(GLOB TESTS tests/unittests/test-*.js)
relative_path(TESTS "${CMAKE_CURRENT_SOURCE_DIR}" ${TESTS})

include(${CMAKE_CURRENT_SOURCE_DIR}/cmake/QuickJSModule.cmake)
 
if(DO_TESTS)
  include(CTest)

  # bare qjs: it has no qjs-modules Bun/Node compatibility layer, so a test
  # (or the code it runs) that uses Response, URL, fetch, ... as a bare global
  # instead of importing the project's own class fails here instead of
  # silently getting the compat layer's lookalike. Needs a qjs that searches
  # QUICKJS_MODULE_PATH for native modules such as lws.so.
  foreach(TEST ${TESTS})
    basename(BASE "${TEST}")
    string(REPLACE "test_" "" NAME "${BASE}")

    add_test(
      NAME "${BASE}"
      WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}"
      COMMAND
        env
        "QUICKJS_MODULE_PATH=${CMAKE_CURRENT_BINARY_DIR};${QUICKJS_C_MODULE_DIR};${QUICKJS_JS_MODULE_DIR}"
        "${QJS}" "${TEST}")
  endforeach(TEST ${TESTS})
endif(DO_TESTS)
