#ifndef VS_API3_BRIDGE_H
#define VS_API3_BRIDGE_H

#include "VapourSynth4.h"

#ifdef _WIN32
#  ifdef VS_API3_BRIDGE_EXPORTS
#    define VS_BRIDGE_API VS_EXTERN_C __declspec(dllexport)
#  else
#    define VS_BRIDGE_API VS_EXTERN_C __declspec(dllimport)
#  endif
#else
#  if defined(__GNUC__) && __GNUC__ >= 4
#    define VS_BRIDGE_API VS_EXTERN_C __attribute__((visibility("default")))
#  else
#    define VS_BRIDGE_API VS_EXTERN_C
#  endif
#endif

VS_BRIDGE_API void VS_CC vs_api3_bridge_init_shim(
    VSPlugin *plugin,
    const VSPLUGINAPI *vspapi,
    const char *shimPathUtf8) VS_NOEXCEPT;

VS_BRIDGE_API const char *VS_CC vs_api3_bridge_version(void) VS_NOEXCEPT;

#endif /* VS_API3_BRIDGE_H */
