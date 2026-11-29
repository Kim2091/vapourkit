project('vs_api3_bridge', 'cpp',
  version : '1.0.0',
  default_options : [
    'cpp_std=c++20',
    'warning_level=2',
    'buildtype=release',
  ]
)

inc = include_directories('include')
cxx = meson.get_compiler('cpp')

extra_deps = []
if host_machine.system() != 'windows'
  extra_deps += cxx.find_library('dl', required : false)
endif

shim_rpath = ''
if host_machine.system() == 'darwin'
  shim_rpath = '@loader_path'
elif host_machine.system() != 'windows'
  shim_rpath = '$ORIGIN'
endif

bridge_lib = shared_library('vs_api3_bridge',
  'src/vs_api3_bridge.cpp',
  include_directories : inc,
  cpp_args : ['-DVS_API3_BRIDGE_EXPORTS'],
  dependencies : extra_deps,
  name_prefix : '',
  gnu_symbol_visibility : 'hidden',
  install : true,
)

shim_lib = shared_module('vs_api3_shim',
  'src/vs_api3_shim.cpp',
  include_directories : inc,
  link_with : bridge_lib,
  dependencies : extra_deps,
  name_prefix : '',
  gnu_symbol_visibility : 'hidden',
  build_rpath : shim_rpath,
  install_rpath : shim_rpath,
  install : true,
)

if get_option('build_tests')
  test_inc = include_directories('tests/vendor')
  conformance_plugin = shared_module('api3_conformance_plugin',
    'tests/api3_conformance_plugin.cpp',
    include_directories : test_inc,
    name_prefix : '',
    gnu_symbol_visibility : 'hidden',
    install : false,
  )
endif
