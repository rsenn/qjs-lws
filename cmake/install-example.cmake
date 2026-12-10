# install-example.cmake: run at install time (see install_example() in CMakeLists.txt).
#
# Installs an example's own library files to <prefix>/lib/qjs-lws/<EX_NAME>/ and its entry script to
# <prefix>/bin/<EX_RENAME>, rewriting the import paths of all of them for the installed layout:
#   '../../lib/X'   -> 'X'      the project's lib/ files sit in the QuickJS module dir, bare specifiers
#   '../lib/fetch.js' -> 'fetch'  (examples/search.js)
#   './LIB'         -> '<prefix>/lib/qjs-lws/<EX_NAME>/LIB' in the entry script (LIB: a file of EX_LIBS);
#                      the library files import each other as './LIB', which stays valid next to each other
# Input variables: EX_NAME, EX_ENTRY (source path), EX_RENAME, EX_LIBS (source paths). The paths are computed from
# CMAKE_INSTALL_PREFIX of the install, not of the configure step, so --prefix and DESTDIR work.
set(_root "$ENV{DESTDIR}${CMAKE_INSTALL_PREFIX}")
set(_libdir "${CMAKE_INSTALL_PREFIX}/lib/qjs-lws/${EX_NAME}")

function(_ex_read out src entry)
  file(READ "${src}" c)
  string(REPLACE "'../../lib/" "'" c "${c}")
  string(REPLACE "'../lib/fetch.js'" "'fetch'" c "${c}")
  if(entry)
    foreach(l ${EX_LIBS})
      get_filename_component(n "${l}" NAME)
      string(REPLACE "'./${n}'" "'${_libdir}/${n}'" c "${c}")
    endforeach()
  endif()
  set(${out} "${c}" PARENT_SCOPE)
endfunction()

foreach(l ${EX_LIBS})
  get_filename_component(n "${l}" NAME)
  _ex_read(c "${l}" FALSE)
  file(WRITE "${_root}/lib/qjs-lws/${EX_NAME}/${n}" "${c}")
  message(STATUS "Installing: ${_root}/lib/qjs-lws/${EX_NAME}/${n}")
endforeach()

_ex_read(c "${EX_ENTRY}" TRUE)
file(WRITE "${_root}/bin/${EX_RENAME}" "${c}")
execute_process(COMMAND chmod 755 "${_root}/bin/${EX_RENAME}")
message(STATUS "Installing: ${_root}/bin/${EX_RENAME}")
