#include "vs_api3_bridge.h"

#include <string>

#ifdef _WIN32
#  define WIN32_LEAN_AND_MEAN
#  include <windows.h>

static std::string currentModulePathUtf8() {
    HMODULE hm = nullptr;
    if (!GetModuleHandleExW(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
            reinterpret_cast<LPCWSTR>(&currentModulePathUtf8),
            &hm)) {
        return {};
    }
    std::wstring buf(32768, L'\0');
    DWORD len = GetModuleFileNameW(hm, buf.data(), static_cast<DWORD>(buf.size()));
    if (len == 0 || len >= buf.size()) {
        return {};
    }
    buf.resize(len);
    int utf8Len = WideCharToMultiByte(CP_UTF8, 0, buf.data(), static_cast<int>(buf.size()), nullptr, 0, nullptr, nullptr);
    if (utf8Len <= 0) {
        return {};
    }
    std::string out(static_cast<size_t>(utf8Len), '\0');
    WideCharToMultiByte(CP_UTF8, 0, buf.data(), static_cast<int>(buf.size()), out.data(), utf8Len, nullptr, nullptr);
    return out;
}
#else
#  include <dlfcn.h>

static std::string currentModulePathUtf8() {
    Dl_info info{};
    if (dladdr(reinterpret_cast<const void *>(&currentModulePathUtf8), &info) == 0 || !info.dli_fname) {
        return {};
    }
    return std::string(info.dli_fname);
}
#endif

VS_EXTERNAL_API(void) VapourSynthPluginInit2(VSPlugin *plugin, const VSPLUGINAPI *vspapi) {
    const std::string shimPath = currentModulePathUtf8();
    vs_api3_bridge_init_shim(plugin, vspapi, shimPath.c_str());
}
