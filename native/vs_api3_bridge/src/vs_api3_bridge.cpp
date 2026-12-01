#include "vs_api3_bridge.h"
#include "VapourSynth3.h"

#include <algorithm>
#include <atomic>
#include <cassert>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <memory>
#include <mutex>
#include <set>
#include <string>
#include <tuple>
#include <unordered_map>
#include <unordered_set>
#include <vector>

#ifdef _WIN32
#  define WIN32_LEAN_AND_MEAN
#  include <windows.h>
#else
#  include <dlfcn.h>
#endif

namespace {

std::atomic<const VSAPI *> g_vsapi4{nullptr};
std::atomic<VSCore *> g_lastCore{nullptr};

inline void captureApi4(VSCore *core, const VSAPI *vsapi) noexcept {
    if (vsapi) {
        g_vsapi4.store(vsapi, std::memory_order_relaxed);
    }
    if (core) {
        g_lastCore.store(core, std::memory_order_relaxed);
    }
}

inline const VSAPI *api4() noexcept {
    return g_vsapi4.load(std::memory_order_acquire);
}

inline void normalizeV3PropError(int *error) noexcept {
    if (error && *error == ::peError) {
        *error = vs3::peUnset;
    }
}

inline int v3PropTouch(const VSAPI *v4, VSMap *map, const char *key, int v4Type) noexcept {
    const int existing = v4->mapGetType(map, key);
    if (existing == v4Type) {
        return 0;
    }
    if (existing != ::ptUnset) {
        return 1;
    }
    return v4->mapSetEmpty(map, key, v4Type);
}

#ifdef _WIN32
std::wstring utf8ToWide(const std::string &s) {
    if (s.empty()) return {};
    int len = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    if (len <= 0) return {};
    std::wstring w(static_cast<size_t>(len), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), w.data(), len);
    return w;
}

std::string wideToUtf8(const std::wstring &w) {
    if (w.empty()) return {};
    int len = WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
    if (len <= 0) return {};
    std::string s(static_cast<size_t>(len), '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), s.data(), len, nullptr, nullptr);
    return s;
}
#endif

std::string pathToUtf8(const std::filesystem::path &p) {
#ifdef _WIN32
    return wideToUtf8(p.wstring());
#else
    return p.string();
#endif
}

std::filesystem::path pathFromUtf8(const std::string &s) {
#ifdef _WIN32
    return std::filesystem::path(utf8ToWide(s));
#else
    return std::filesystem::path(s);
#endif
}

std::string normalizePluginPathKey(const char *pathUtf8) {
    if (!pathUtf8 || !*pathUtf8) return {};
    std::string out(pathUtf8);
    for (char &ch : out) {
        if (ch == '\\') ch = '/';
#ifdef _WIN32
        if (ch >= 'A' && ch <= 'Z') ch = static_cast<char>(ch - 'A' + 'a');
#endif
    }
    return out;
}

// ---------------------------------------------------------------------------
// Thread-local plugin init, filter creation, and output index tracking
// ---------------------------------------------------------------------------

struct InitContext {
    VSPlugin *plugin = nullptr;
    const VSPLUGINAPI *vspapi = nullptr;
    std::string targetPathUtf8;
    bool configured = false;
    // From configPlugin, for naming the plugin when one of its functions runs.
    std::string pluginNamespace;
    std::string pluginName;
};

thread_local InitContext *t_initCtx = nullptr;
thread_local int t_outputIndex = 0;

struct OutputIndexGuard {
    int prev;
    explicit OutputIndexGuard(int idx) noexcept : prev(t_outputIndex) {
        t_outputIndex = idx;
    }
    ~OutputIndexGuard() {
        t_outputIndex = prev;
    }
};

struct CreateContext {
    std::unordered_map<VSNode *, int> liveNodes;
};

thread_local std::vector<CreateContext *> t_createStack;

struct CreateContextGuard {
    CreateContext ctx;
    CreateContextGuard() { t_createStack.push_back(&ctx); }
    ~CreateContextGuard() { t_createStack.pop_back(); }
};

void recordLiveNode(VSNode *node) {
    if (!node || t_createStack.empty()) return;
    t_createStack.back()->liveNodes[node]++;
}

void releaseLiveNode(VSNode *node) {
    if (!node || t_createStack.empty()) return;
    auto &map = t_createStack.back()->liveNodes;
    auto it = map.find(node);
    if (it != map.end()) {
        if (--(it->second) <= 0) {
            map.erase(it);
        }
    }
}

// ---------------------------------------------------------------------------
// Global state: registered funcs, plugin paths, canonical formats, infos
// ---------------------------------------------------------------------------

struct RegisteredFunc {
    vs3::VSPublicFunction func = nullptr;
    void *userData = nullptr;
    std::string pluginNamespace;
    std::string pluginName;
};

struct CoreInfoSlot {
    std::string versionStorage;
    vs3::VSCoreInfo info{};
};

std::mutex g_stateMutex;
std::vector<std::unique_ptr<RegisteredFunc>> g_registeredFuncs;
std::unordered_map<std::string, std::string> g_pluginTargetByShimPath;
std::unordered_set<std::string> g_api3PluginIds;
std::unordered_map<const VSNode *, std::unique_ptr<vs3::VSVideoInfo>> g_nodeInfoCache;
std::unordered_map<VSCore *, std::unique_ptr<CoreInfoSlot>> g_coreInfoCache;
// (core, namespace) pairs already warned about, so each script warns once per plugin.
std::set<std::pair<VSCore *, std::string>> g_warnedApi3Uses;

struct FormatKey {
    int colorFamily;
    int sampleType;
    int bitsPerSample;
    int subSamplingW;
    int subSamplingH;

    bool operator==(const FormatKey &o) const noexcept {
        return colorFamily == o.colorFamily && sampleType == o.sampleType &&
               bitsPerSample == o.bitsPerSample && subSamplingW == o.subSamplingW &&
               subSamplingH == o.subSamplingH;
    }
};

struct FormatKeyHash {
    size_t operator()(const FormatKey &k) const noexcept {
        size_t h = static_cast<size_t>(k.colorFamily);
        h = h * 131 + static_cast<size_t>(k.sampleType);
        h = h * 131 + static_cast<size_t>(k.bitsPerSample);
        h = h * 131 + static_cast<size_t>(k.subSamplingW);
        h = h * 131 + static_cast<size_t>(k.subSamplingH);
        return h;
    }
};

std::unordered_map<int, std::unique_ptr<vs3::VSFormat>> g_formatsById;
std::unordered_map<FormatKey, vs3::VSFormat *, FormatKeyHash> g_formatsByKey;
int g_nextCustomFormatOffset = 1000;
bool g_presetsInitialized = false;

int colorFamilyFromV3(int cf) noexcept {
    switch (cf) {
        case vs3::cmGray: return ::cfGray;
        case vs3::cmRGB: return ::cfRGB;
        case vs3::cmYUV:
        case vs3::cmYCoCg: return ::cfYUV;
        default: return ::cfUndefined;
    }
}

int colorFamilyToV3(int cf) noexcept {
    switch (cf) {
        case ::cfGray: return vs3::cmGray;
        case ::cfRGB: return vs3::cmRGB;
        case ::cfYUV: return vs3::cmYUV;
        default: return 0;
    }
}

void buildFormatName(char (&out)[32], int cf, int st, int bps, int ssw, int ssh) noexcept {
    char suffix[16];
    if (st == vs3::stFloat) {
        std::snprintf(suffix, sizeof(suffix), "%s", (bps == 32) ? "S" : "H");
    } else {
        std::snprintf(suffix, sizeof(suffix), "%d", (cf == vs3::cmRGB ? 3 : 1) * bps);
    }
    const char *yuvName = nullptr;
    switch (cf) {
        case vs3::cmGray:
            std::snprintf(out, sizeof(out), "Gray%s", suffix);
            break;
        case vs3::cmRGB:
            std::snprintf(out, sizeof(out), "RGB%s", suffix);
            break;
        case vs3::cmYUV:
            if (ssw == 1 && ssh == 1) yuvName = "420";
            else if (ssw == 1 && ssh == 0) yuvName = "422";
            else if (ssw == 0 && ssh == 0) yuvName = "444";
            else if (ssw == 2 && ssh == 2) yuvName = "410";
            else if (ssw == 2 && ssh == 0) yuvName = "411";
            else if (ssw == 0 && ssh == 1) yuvName = "440";
            if (yuvName) std::snprintf(out, sizeof(out), "YUV%sP%s", yuvName, suffix);
            else std::snprintf(out, sizeof(out), "YUVssw%dssh%dP%s", ssw, ssh, suffix);
            break;
        case vs3::cmYCoCg:
            std::snprintf(out, sizeof(out), "YCoCgssw%dssh%dP%s", ssw, ssh, suffix);
            break;
        default:
            std::snprintf(out, sizeof(out), "Unknown");
            break;
    }
}

const vs3::VSFormat *insertFormatLocked(int cf, int st, int bps, int ssw, int ssh, const char *nameOverride, int idOverride) {
    FormatKey key{cf, st, bps, ssw, ssh};
    auto it = g_formatsByKey.find(key);
    if (it != g_formatsByKey.end()) {
        return it->second;
    }
    auto fmt = std::make_unique<vs3::VSFormat>();
    std::memset(fmt.get(), 0, sizeof(vs3::VSFormat));
    if (nameOverride) {
        std::snprintf(fmt->name, sizeof(fmt->name), "%s", nameOverride);
    } else {
        buildFormatName(fmt->name, cf, st, bps, ssw, ssh);
    }
    fmt->id = (idOverride != 0) ? idOverride : (cf + g_nextCustomFormatOffset++);
    fmt->colorFamily = cf;
    fmt->sampleType = st;
    fmt->bitsPerSample = bps;
    int bytes = 1;
    while (bytes * 8 < bps) bytes *= 2;
    fmt->bytesPerSample = bytes;
    fmt->subSamplingW = ssw;
    fmt->subSamplingH = ssh;
    fmt->numPlanes = (cf == vs3::cmGray || cf == vs3::cmCompat) ? 1 : 3;

    vs3::VSFormat *raw = fmt.get();
    g_formatsByKey[key] = raw;
    g_formatsById[fmt->id] = std::move(fmt);
    return raw;
}

void initPresetsLocked() {
    if (g_presetsInitialized) return;
    g_presetsInitialized = true;

    insertFormatLocked(vs3::cmGray, vs3::stInteger,  8, 0, 0, "Gray8", vs3::pfGray8);
    insertFormatLocked(vs3::cmGray, vs3::stInteger, 16, 0, 0, "Gray16", vs3::pfGray16);
    insertFormatLocked(vs3::cmGray, vs3::stFloat,   16, 0, 0, "GrayH", vs3::pfGrayH);
    insertFormatLocked(vs3::cmGray, vs3::stFloat,   32, 0, 0, "GrayS", vs3::pfGrayS);

    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 8, 1, 1, "YUV420P8", vs3::pfYUV420P8);
    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 8, 1, 0, "YUV422P8", vs3::pfYUV422P8);
    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 8, 0, 0, "YUV444P8", vs3::pfYUV444P8);
    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 8, 2, 2, "YUV410P8", vs3::pfYUV410P8);
    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 8, 2, 0, "YUV411P8", vs3::pfYUV411P8);
    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 8, 0, 1, "YUV440P8", vs3::pfYUV440P8);

    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 9, 1, 1, "YUV420P9", vs3::pfYUV420P9);
    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 9, 1, 0, "YUV422P9", vs3::pfYUV422P9);
    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 9, 0, 0, "YUV444P9", vs3::pfYUV444P9);

    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 10, 1, 1, "YUV420P10", vs3::pfYUV420P10);
    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 10, 1, 0, "YUV422P10", vs3::pfYUV422P10);
    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 10, 0, 0, "YUV444P10", vs3::pfYUV444P10);

    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 12, 1, 1, "YUV420P12", vs3::pfYUV420P12);
    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 12, 1, 0, "YUV422P12", vs3::pfYUV422P12);
    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 12, 0, 0, "YUV444P12", vs3::pfYUV444P12);

    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 14, 1, 1, "YUV420P14", vs3::pfYUV420P14);
    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 14, 1, 0, "YUV422P14", vs3::pfYUV422P14);
    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 14, 0, 0, "YUV444P14", vs3::pfYUV444P14);

    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 16, 1, 1, "YUV420P16", vs3::pfYUV420P16);
    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 16, 1, 0, "YUV422P16", vs3::pfYUV422P16);
    insertFormatLocked(vs3::cmYUV,  vs3::stInteger, 16, 0, 0, "YUV444P16", vs3::pfYUV444P16);

    insertFormatLocked(vs3::cmYUV,  vs3::stFloat,   16, 0, 0, "YUV444PH", vs3::pfYUV444PH);
    insertFormatLocked(vs3::cmYUV,  vs3::stFloat,   32, 0, 0, "YUV444PS", vs3::pfYUV444PS);

    insertFormatLocked(vs3::cmRGB,  vs3::stInteger,  8, 0, 0, "RGB24", vs3::pfRGB24);
    insertFormatLocked(vs3::cmRGB,  vs3::stInteger,  9, 0, 0, "RGB27", vs3::pfRGB27);
    insertFormatLocked(vs3::cmRGB,  vs3::stInteger, 10, 0, 0, "RGB30", vs3::pfRGB30);
    insertFormatLocked(vs3::cmRGB,  vs3::stInteger, 16, 0, 0, "RGB48", vs3::pfRGB48);
    insertFormatLocked(vs3::cmRGB,  vs3::stFloat,   16, 0, 0, "RGBH", vs3::pfRGBH);
    insertFormatLocked(vs3::cmRGB,  vs3::stFloat,   32, 0, 0, "RGBS", vs3::pfRGBS);
}

const vs3::VSFormat *getOrCreateV3Format(int cf, int st, int bps, int ssw, int ssh) {
    if (cf == 0 || cf == vs3::cmCompat) return nullptr;
    if (ssw < 0 || ssh < 0 || ssw > 4 || ssh > 4) return nullptr;
    if (st < 0 || st > 1) return nullptr;
    if ((cf == vs3::cmGray || cf == vs3::cmRGB) && (ssw != 0 || ssh != 0)) return nullptr;
    if (st == vs3::stFloat && bps != 16 && bps != 32) return nullptr;
    if (bps < 8 || bps > 32) return nullptr;

    std::lock_guard<std::mutex> lock(g_stateMutex);
    initPresetsLocked();
    return insertFormatLocked(cf, st, bps, ssw, ssh, nullptr, 0);
}

const vs3::VSFormat *toV3Format(const VSVideoFormat *f) {
    if (!f || f->colorFamily == ::cfUndefined) return nullptr;
    int cf = colorFamilyToV3(f->colorFamily);
    if (cf == 0) return nullptr;
    return getOrCreateV3Format(cf, f->sampleType, f->bitsPerSample, f->subSamplingW, f->subSamplingH);
}

bool toV4Format(VSVideoFormat &out, const vs3::VSFormat *f, VSCore *core) {
    if (!f || f->colorFamily == vs3::cmCompat) {
        out = {};
        return false;
    }
    int v4cf = colorFamilyFromV3(f->colorFamily);
    if (v4cf == ::cfUndefined) {
        out = {};
        return false;
    }
    return api4()->queryVideoFormat(&out, v4cf, f->sampleType, f->bitsPerSample, f->subSamplingW, f->subSamplingH, core) != 0;
}

// ---------------------------------------------------------------------------
// Argument string translation
// ---------------------------------------------------------------------------

std::vector<std::string> splitStr(const std::string &s, char delim) {
    std::vector<std::string> out;
    size_t start = 0;
    while (start < s.size()) {
        size_t pos = s.find(delim, start);
        if (pos == std::string::npos) pos = s.size();
        if (pos > start) {
            out.push_back(s.substr(start, pos - start));
        }
        start = pos + 1;
    }
    return out;
}

std::string translateV3ArgsToV4(const char *args) {
    if (!args || !*args) return {};
    std::string out;
    for (const auto &item : splitStr(args, ';')) {
        auto parts = splitStr(item, ':');
        if (parts.size() >= 2) {
            if (parts[1] == "clip") parts[1] = "vnode";
            else if (parts[1] == "clip[]") parts[1] = "vnode[]";
            else if (parts[1] == "frame") parts[1] = "vframe";
            else if (parts[1] == "frame[]") parts[1] = "vframe[]";
        }
        for (size_t i = 0; i < parts.size(); ++i) {
            if (i > 0) out += ':';
            out += parts[i];
        }
        out += ';';
    }
    return out;
}

std::string translateV4ArgsToV3(const char *args, bool &v3Compatible) {
    v3Compatible = true;
    if (!args || !*args) return {};
    std::string out;
    for (const auto &item : splitStr(args, ';')) {
        auto parts = splitStr(item, ':');
        if (parts.size() >= 2) {
            if (parts[1] == "vnode") parts[1] = "clip";
            else if (parts[1] == "vnode[]") parts[1] = "clip[]";
            else if (parts[1] == "vframe") parts[1] = "frame";
            else if (parts[1] == "vframe[]") parts[1] = "frame[]";
            else if (parts[1] == "anode" || parts[1] == "anode[]" || parts[1] == "aframe" || parts[1] == "aframe[]") {
                v3Compatible = false;
                return {};
            }
        }
        std::vector<std::string> kept;
        for (size_t i = 0; i < parts.size(); ++i) {
            if (i >= 2 && parts[i] == "gpu") {
                v3Compatible = false;
                return {};
            }
            if (i >= 2 && parts[i] == "all") {
                continue;
            }
            kept.push_back(parts[i]);
        }
        for (size_t i = 0; i < kept.size(); ++i) {
            if (i > 0) out += ':';
            out += kept[i];
        }
        out += ';';
    }
    return out;
}

// ---------------------------------------------------------------------------
// Forward declaration of g_vsapi3 & logging state (referenced in v3FreeCore)
// ---------------------------------------------------------------------------

extern const vs3::VSAPI g_vsapi3;

std::mutex g_logMutex;
std::unordered_map<int, std::pair<VSLogHandle *, VSCore *>> g_logHandles;
int g_nextLogId = 1;
int g_legacyLogId = -1;

// ---------------------------------------------------------------------------
// Filter instance bridging (supports single and multi-output filters)
// ---------------------------------------------------------------------------

struct SharedFilterState {
    vs3::VSFilterGetFrame api3GetFrame = nullptr;
    vs3::VSFilterFree api3Free = nullptr;
    void *userInstanceData = nullptr;
    std::vector<vs3::VSVideoInfo> v3vis;
    bool hasVi = false;
    bool makeLinear = false;
    int linearThreshold = 0;
    int lastFrame = -1;
    bool needsSerialLock = false;
    std::mutex serialMutex;
    VSCore *core = nullptr;
    bool freeOnDestroy = false;

    ~SharedFilterState() {
        if (freeOnDestroy && api3Free) {
            api3Free(userInstanceData, core, &g_vsapi3);
        }
    }
};

struct OutputFilterHandle {
    std::shared_ptr<SharedFilterState> state;
    int outputIndex = 0;
};

static const VSFrame *VS_CC bridgeGetFrame(
    int n,
    int activationReason,
    void *instanceData,
    void **frameData,
    VSFrameContext *frameCtx,
    VSCore *core,
    const VSAPI *vsapi) VS_NOEXCEPT
{
    captureApi4(core, vsapi);
    auto *handle = static_cast<OutputFilterHandle *>(instanceData);
    SharedFilterState *state = handle->state.get();

    OutputIndexGuard idxGuard(handle->outputIndex);
    std::unique_lock<std::mutex> serialLock(state->serialMutex, std::defer_lock);
    if (state->needsSerialLock || state->makeLinear) {
        serialLock.lock();
    }

    if (state->makeLinear && activationReason == ::arInitial) {
        if (state->lastFrame < n && state->lastFrame > n - state->linearThreshold) {
            for (int i = state->lastFrame + 1; i < n; ++i) {
                const vs3::VSFrameRef *f = state->api3GetFrame(
                    i, vs3::arInitial, &state->userInstanceData, frameData, frameCtx, core, &g_vsapi3);
                if (!f) return nullptr;
                const VSFrame *v4f = reinterpret_cast<const VSFrame *>(f);
                vsapi->cacheFrame(v4f, i, frameCtx);
                vsapi->freeFrame(v4f);
            }
        }
        const vs3::VSFrameRef *f = state->api3GetFrame(
            n, vs3::arInitial, &state->userInstanceData, frameData, frameCtx, core, &g_vsapi3);
        if (f) {
            state->lastFrame = n;
        }
        return reinterpret_cast<const VSFrame *>(f);
    }

    int v3Reason = activationReason;
    if (activationReason == ::arAllFramesReady) {
        v3Reason = vs3::arAllFramesReady;
    }
    const vs3::VSFrameRef *res = state->api3GetFrame(
        n, v3Reason, &state->userInstanceData, frameData, frameCtx, core, &g_vsapi3);
    return reinterpret_cast<const VSFrame *>(res);
}

static void VS_CC bridgeFree(void *instanceData, VSCore *core, const VSAPI *vsapi) VS_NOEXCEPT {
    captureApi4(core, vsapi);
    auto *handle = static_cast<OutputFilterHandle *>(instanceData);
    if (!handle) return;
    if (handle->state && core) {
        handle->state->core = core;
    }
    delete handle;
}

// ---------------------------------------------------------------------------
// API 3 VSAPI implementation
// ---------------------------------------------------------------------------

static VSCore *VS_CC v3CreateCore(int threads) VS_NOEXCEPT {
    const VSAPI *v4 = api4();
    if (!v4) return nullptr;
    VSCore *core = v4->createCore(0);
    if (core && threads != 0) {
        v4->setThreadCount(threads, core);
    }
    return core;
}

static void VS_CC v3FreeCore(VSCore *core) VS_NOEXCEPT {
    if (!core) return;
    {
        std::lock_guard<std::mutex> lock(g_stateMutex);
        g_coreInfoCache.erase(core);
    }
    {
        std::lock_guard<std::mutex> lock(g_logMutex);
        for (auto it = g_logHandles.begin(); it != g_logHandles.end(); ) {
            if (it->second.second == core) {
                if (it->first == g_legacyLogId) {
                    g_legacyLogId = -1;
                }
                it = g_logHandles.erase(it);
            } else {
                ++it;
            }
        }
    }
    VSCore *expected = core;
    g_lastCore.compare_exchange_strong(expected, nullptr, std::memory_order_relaxed);
    api4()->freeCore(core);
}

static const vs3::VSCoreInfo *VS_CC v3GetCoreInfo(VSCore *core) VS_NOEXCEPT {
    const VSAPI *v4 = api4();
    if (!v4 || !core) return nullptr;
    ::VSCoreInfo info4{};
    v4->getCoreInfo(core, &info4);
    const char *verStr = info4.versionString ? info4.versionString : "";

    std::lock_guard<std::mutex> lock(g_stateMutex);
    auto &slot = g_coreInfoCache[core];
    if (!slot) {
        slot = std::make_unique<CoreInfoSlot>();
        slot->versionStorage = verStr;
        slot->info.versionString = slot->versionStorage.c_str();
    } else if (slot->versionStorage != verStr) {
        slot->versionStorage = verStr;
        slot->info.versionString = slot->versionStorage.c_str();
    }
    slot->info.core = info4.core;
    slot->info.api = VS3_API_VERSION;
    slot->info.numThreads = info4.numThreads;
    slot->info.maxFramebufferSize = info4.maxFramebufferSize;
    slot->info.usedFramebufferSize = info4.usedFramebufferSize;
    return &slot->info;
}

static void VS_CC v3GetCoreInfo2(VSCore *core, vs3::VSCoreInfo *info) VS_NOEXCEPT {
    if (!info) return;
    const vs3::VSCoreInfo *cached = v3GetCoreInfo(core);
    if (cached) *info = *cached;
}

static const vs3::VSFrameRef *VS_CC v3CloneFrameRef(const vs3::VSFrameRef *f) VS_NOEXCEPT {
    return reinterpret_cast<const vs3::VSFrameRef *>(api4()->addFrameRef(reinterpret_cast<const VSFrame *>(f)));
}

static vs3::VSNodeRef *VS_CC v3CloneNodeRef(vs3::VSNodeRef *node) VS_NOEXCEPT {
    VSNode *n = api4()->addNodeRef(reinterpret_cast<VSNode *>(node));
    recordLiveNode(n);
    return reinterpret_cast<vs3::VSNodeRef *>(n);
}

static vs3::VSFuncRef *VS_CC v3CloneFuncRef(vs3::VSFuncRef *f) VS_NOEXCEPT {
    return reinterpret_cast<vs3::VSFuncRef *>(api4()->addFunctionRef(reinterpret_cast<VSFunction *>(f)));
}

static void VS_CC v3FreeFrame(const vs3::VSFrameRef *f) VS_NOEXCEPT {
    api4()->freeFrame(reinterpret_cast<const VSFrame *>(f));
}

static void VS_CC v3FreeNode(vs3::VSNodeRef *node) VS_NOEXCEPT {
    VSNode *n = reinterpret_cast<VSNode *>(node);
    releaseLiveNode(n);
    api4()->freeNode(n);
}

static void VS_CC v3FreeFunc(vs3::VSFuncRef *f) VS_NOEXCEPT {
    api4()->freeFunction(reinterpret_cast<VSFunction *>(f));
}

static vs3::VSFrameRef *VS_CC v3NewVideoFrame(
    const vs3::VSFormat *format, int width, int height, const vs3::VSFrameRef *propSrc, VSCore *core) VS_NOEXCEPT
{
    VSVideoFormat v4fmt{};
    if (!toV4Format(v4fmt, format, core)) return nullptr;
    return reinterpret_cast<vs3::VSFrameRef *>(
        api4()->newVideoFrame(&v4fmt, width, height, reinterpret_cast<const VSFrame *>(propSrc), core));
}

static vs3::VSFrameRef *VS_CC v3NewVideoFrame2(
    const vs3::VSFormat *format, int width, int height,
    const vs3::VSFrameRef **planeSrc, const int *planes,
    const vs3::VSFrameRef *propSrc, VSCore *core) VS_NOEXCEPT
{
    VSVideoFormat v4fmt{};
    if (!toV4Format(v4fmt, format, core)) return nullptr;
    return reinterpret_cast<vs3::VSFrameRef *>(
        api4()->newVideoFrame2(
            &v4fmt, width, height,
            reinterpret_cast<const VSFrame **>(planeSrc), planes,
            reinterpret_cast<const VSFrame *>(propSrc), core));
}

static vs3::VSFrameRef *VS_CC v3CopyFrame(const vs3::VSFrameRef *f, VSCore *core) VS_NOEXCEPT {
    return reinterpret_cast<vs3::VSFrameRef *>(api4()->copyFrame(reinterpret_cast<const VSFrame *>(f), core));
}

static void VS_CC v3CopyFrameProps(const vs3::VSFrameRef *src, vs3::VSFrameRef *dst, VSCore *core) VS_NOEXCEPT {
    (void)core;
    const VSAPI *v4 = api4();
    const VSMap *srcMap = v4->getFramePropertiesRO(reinterpret_cast<const VSFrame *>(src));
    VSMap *dstMap = v4->getFramePropertiesRW(reinterpret_cast<VSFrame *>(dst));
    if (srcMap && dstMap) {
        v4->clearMap(dstMap);
        v4->copyMap(srcMap, dstMap);
    }
}

static void VS_CC v3RegisterFunction(
    const char *name, const char *args, vs3::VSPublicFunction argsFunc, void *functionData, VSPlugin *plugin) VS_NOEXCEPT;

static VSPlugin *VS_CC v3GetPluginById(const char *identifier, VSCore *core) VS_NOEXCEPT {
    return api4()->getPluginByID(identifier, core);
}

static VSPlugin *VS_CC v3GetPluginByNs(const char *ns, VSCore *core) VS_NOEXCEPT {
    return api4()->getPluginByNamespace(ns, core);
}

static VSMap *VS_CC v3GetPlugins(VSCore *core) VS_NOEXCEPT {
    const VSAPI *v4 = api4();
    VSMap *m = v4->createMap();
    int num = 0;
    for (VSPlugin *p = v4->getNextPlugin(nullptr, core); p != nullptr; p = v4->getNextPlugin(p, core)) {
        const char *ns = v4->getPluginNamespace(p);
        const char *id = v4->getPluginID(p);
        const char *nm = v4->getPluginName(p);
        std::string entry = std::string(ns ? ns : "") + ";" + (id ? id : "") + ";" + (nm ? nm : "");
        std::string key = "Plugin" + std::to_string(++num);
        v4->mapSetData(m, key.c_str(), entry.c_str(), static_cast<int>(entry.size()), dtUtf8, maReplace);
    }
    return m;
}

static VSMap *VS_CC v3GetFunctions(VSPlugin *plugin) VS_NOEXCEPT {
    const VSAPI *v4 = api4();
    VSMap *m = v4->createMap();
    for (VSPluginFunction *f = v4->getNextPluginFunction(nullptr, plugin); f != nullptr; f = v4->getNextPluginFunction(f, plugin)) {
        const char *fname = v4->getPluginFunctionName(f);
        const char *fargs = v4->getPluginFunctionArguments(f);
        bool compat = true;
        std::string v3args = translateV4ArgsToV3(fargs, compat);
        if (!compat || !fname) continue;
        std::string entry = std::string(fname) + ";" + v3args;
        v4->mapSetData(m, fname, entry.c_str(), static_cast<int>(entry.size()), dtUtf8, maReplace);
    }
    return m;
}

static void VS_CC v3CreateFilter(
    const VSMap *in, VSMap *out, const char *name,
    vs3::VSFilterInit init, vs3::VSFilterGetFrame getFrame, vs3::VSFilterFree freeFunc,
    int filterMode, int flags, void *instanceData, VSCore *core) VS_NOEXCEPT
{
    const VSAPI *v4 = api4();
    if (!in || !out || !name || !init || !getFrame || !core || !v4) {
        if (out && v4) v4->mapSetError(out, "API3 bridge: invalid createFilter arguments");
        return;
    }

    if (flags & ~(vs3::nfNoCache | vs3::nfIsCache | vs3::nfMakeLinear)) {
        v4->mapSetError(out, (std::string("Filter ") + name + " specified unknown flags").c_str());
        return;
    }
    if ((flags & vs3::nfIsCache) && !(flags & vs3::nfNoCache)) {
        v4->mapSetError(out, (std::string("Filter ") + name + " specified nfIsCache without nfNoCache").c_str());
        return;
    }

    int v4Mode = ::fmParallel;
    switch (filterMode) {
        case vs3::fmParallel: v4Mode = ::fmParallel; break;
        case vs3::fmParallelRequests: v4Mode = ::fmParallelRequests; break;
        case vs3::fmUnordered: v4Mode = ::fmUnordered; break;
        case vs3::fmSerial: v4Mode = ::fmFrameState; break;
        default:
            v4->mapSetError(out, (std::string("Invalid filter mode specified for ") + name).c_str());
            return;
    }

    auto state = std::make_shared<SharedFilterState>();
    state->api3GetFrame = getFrame;
    state->api3Free = freeFunc;
    state->userInstanceData = instanceData;
    state->core = core;

    VSMap *inCopy = v4->createMap();
    v4->copyMap(in, inCopy);

    init(inCopy, out, &state->userInstanceData, reinterpret_cast<vs3::VSNode *>(state.get()), core, &g_vsapi3);
    v4->freeMap(inCopy);

    if (v4->mapGetError(out) != nullptr) {
        return;
    }
    if (!state->hasVi || state->v3vis.empty()) {
        v4->mapSetError(out, (std::string("Filter ") + name + " didn't set valid videoinfo").c_str());
        return;
    }

    std::vector<::VSVideoInfo> v4vis;
    v4vis.reserve(state->v3vis.size());
    for (const vs3::VSVideoInfo &v3vi : state->v3vis) {
        const bool dimsValid = (v3vi.width == 0 && v3vi.height == 0) || (v3vi.width > 0 && v3vi.height > 0);
        if (v3vi.numFrames <= 0 || !dimsValid) {
            v4->mapSetError(out, (std::string("Filter ") + name + " didn't set valid videoinfo").c_str());
            return;
        }
        ::VSVideoInfo v4vi{};
        if (v3vi.format != nullptr) {
            if (!toV4Format(v4vi.format, v3vi.format, core)) {
                v4->mapSetError(out, (std::string("Filter ") + name + " uses an unsupported format").c_str());
                return;
            }
        }
        v4vi.fpsNum = v3vi.fpsNum;
        v4vi.fpsDen = v3vi.fpsDen;
        v4vi.width = v3vi.width;
        v4vi.height = v3vi.height;
        v4vi.numFrames = v3vi.numFrames;
        v4vis.push_back(v4vi);
    }

    state->freeOnDestroy = true;
    state->needsSerialLock = (v4vis.size() > 1 && v4Mode != ::fmParallel);

    std::vector<VSNode *> ownedInNodes;
    std::unordered_set<VSNode *> seenDeps;
    std::vector<VSFilterDependency> deps;

    auto addDep = [&](VSNode *dep) {
        if (dep && seenDeps.insert(dep).second) {
            deps.push_back(VSFilterDependency{dep, ::rpGeneral});
        }
    };

    const int numKeys = v4->mapNumKeys(in);
    for (int i = 0; i < numKeys; ++i) {
        const char *key = v4->mapGetKey(in, i);
        if (v4->mapGetType(in, key) == ::ptVideoNode) {
            const int numElems = v4->mapNumElements(in, key);
            for (int j = 0; j < numElems; ++j) {
                VSNode *sn = v4->mapGetNode(in, key, j, nullptr);
                if (sn) {
                    ownedInNodes.push_back(sn);
                    addDep(sn);
                }
            }
        }
    }

    if (!t_createStack.empty()) {
        for (const auto &kv : t_createStack.back()->liveNodes) {
            if (kv.second > 0) {
                addDep(kv.first);
            }
        }
    }

    std::vector<VSNode *> createdNodes;
    createdNodes.reserve(v4vis.size());
    bool createFailed = false;

    for (size_t i = 0; i < v4vis.size(); ++i) {
        auto *handle = new OutputFilterHandle{state, static_cast<int>(i)};
        VSNode *node = v4->createVideoFilter2(
            name, &v4vis[i], &bridgeGetFrame, &bridgeFree, v4Mode,
            deps.empty() ? nullptr : deps.data(), static_cast<int>(deps.size()),
            handle, core);
        if (!node) {
            delete handle;
            createFailed = true;
            break;
        }
        createdNodes.push_back(node);
    }

    for (VSNode *sn : ownedInNodes) {
        v4->freeNode(sn);
    }

    if (createFailed || createdNodes.empty()) {
        for (VSNode *cn : createdNodes) {
            v4->freeNode(cn);
        }
        v4->mapSetError(out, (std::string("API3 bridge: createVideoFilter2 failed for ") + name).c_str());
        return;
    }

    if ((flags & vs3::nfMakeLinear) && deps.empty() && createdNodes.size() == 1) {
        state->linearThreshold = v4->setLinearFilter(createdNodes[0]);
        state->makeLinear = true;
    } else if (flags & vs3::nfNoCache) {
        for (VSNode *cn : createdNodes) {
            v4->setCacheMode(cn, ::cmForceDisable);
        }
    }

    for (VSNode *cn : createdNodes) {
        v4->mapConsumeNode(out, "clip", cn, maAppend);
    }
}

static void VS_CC v3SetError(VSMap *map, const char *errorMessage) VS_NOEXCEPT {
    api4()->mapSetError(map, errorMessage ? errorMessage : "Error: no error specified");
}

static const char *VS_CC v3GetError(const VSMap *map) VS_NOEXCEPT {
    return api4()->mapGetError(map);
}

static void VS_CC v3SetFilterError(const char *errorMessage, VSFrameContext *frameCtx) VS_NOEXCEPT {
    api4()->setFilterError(errorMessage, frameCtx);
}

static VSMap *VS_CC v3Invoke(VSPlugin *plugin, const char *name, const VSMap *args) VS_NOEXCEPT {
    const VSAPI *v4 = api4();
    if (!v4 || !args) {
        return v4 ? v4->invoke(plugin, name, args) : nullptr;
    }
    bool isApi3Plugin = false;
    const char *pluginId = v4->getPluginID(plugin);
    const std::string shimKey = normalizePluginPathKey(v4->getPluginPath(plugin));
    {
        std::lock_guard<std::mutex> lock(g_stateMutex);
        isApi3Plugin = (pluginId && g_api3PluginIds.find(pluginId) != g_api3PluginIds.end()) ||
                       (!shimKey.empty() && g_pluginTargetByShimPath.find(shimKey) != g_pluginTargetByShimPath.end());
    }
    if (!isApi3Plugin && v4->mapGetType(args, "format") == ::ptInt && v4->mapNumElements(args, "format") == 1) {
        int err = 0;
        const int64_t fmtId3 = v4->mapGetInt(args, "format", 0, &err);
        if (!err && fmtId3 != 0) {
            const vs3::VSFormat *found = nullptr;
            {
                std::lock_guard<std::mutex> lock(g_stateMutex);
                initPresetsLocked();
                auto it = g_formatsById.find(static_cast<int>(fmtId3));
                if (it != g_formatsById.end()) {
                    found = it->second.get();
                }
            }
            if (found) {
                VSCore *core = g_lastCore.load(std::memory_order_relaxed);
                uint32_t v4FmtId = core ? v4->queryVideoFormatID(
                    colorFamilyFromV3(found->colorFamily),
                    found->sampleType, found->bitsPerSample,
                    found->subSamplingW, found->subSamplingH, core) : 0;
                if (v4FmtId != 0) {
                    VSMap *translated = v4->createMap();
                    v4->copyMap(args, translated);
                    v4->mapSetInt(translated, "format", static_cast<int64_t>(v4FmtId), maReplace);
                    VSMap *res = v4->invoke(plugin, name, translated);
                    v4->freeMap(translated);
                    return res;
                }
            }
        }
    }
    return v4->invoke(plugin, name, args);
}

static const vs3::VSFormat *VS_CC v3RegisterFormat(
    int colorFamily, int sampleType, int bitsPerSample, int subSamplingW, int subSamplingH, VSCore *core) VS_NOEXCEPT
{
    (void)core;
    return getOrCreateV3Format(colorFamily, sampleType, bitsPerSample, subSamplingW, subSamplingH);
}

static const vs3::VSFormat *VS_CC v3GetFormatPreset(int id, VSCore *core) VS_NOEXCEPT {
    {
        std::lock_guard<std::mutex> lock(g_stateMutex);
        initPresetsLocked();
        auto it = g_formatsById.find(id);
        if (it != g_formatsById.end()) {
            return it->second.get();
        }
    }
    if ((id & 0xFF000000) != 0) {
        const int v4cf = (id >> 28) & 0xF;
        const int st = (id >> 24) & 0xF;
        const int bps = (id >> 16) & 0xFF;
        const int ssw = (id >> 8) & 0xFF;
        const int ssh = id & 0xFF;
        return v3RegisterFormat(colorFamilyToV3(v4cf), st, bps, ssw, ssh, core);
    }
    return nullptr;
}

static const vs3::VSFrameRef *VS_CC v3GetFrame(int n, vs3::VSNodeRef *node, char *errorMsg, int bufSize) VS_NOEXCEPT {
    return reinterpret_cast<const vs3::VSFrameRef *>(
        api4()->getFrame(n, reinterpret_cast<VSNode *>(node), errorMsg, bufSize));
}

struct AsyncFrameDoneWrap {
    vs3::VSFrameDoneCallback cb;
    void *userData;
};

static void VS_CC v4FrameDoneThunk(void *userData, const VSFrame *f, int n, VSNode *node, const char *errorMsg) VS_NOEXCEPT {
    auto *w = static_cast<AsyncFrameDoneWrap *>(userData);
    w->cb(w->userData, reinterpret_cast<const vs3::VSFrameRef *>(f), n, reinterpret_cast<vs3::VSNodeRef *>(node), errorMsg);
    delete w;
}

static void VS_CC v3GetFrameAsync(int n, vs3::VSNodeRef *node, vs3::VSFrameDoneCallback callback, void *userData) VS_NOEXCEPT {
    auto *w = new AsyncFrameDoneWrap{callback, userData};
    api4()->getFrameAsync(n, reinterpret_cast<VSNode *>(node), &v4FrameDoneThunk, w);
}

static const vs3::VSFrameRef *VS_CC v3GetFrameFilter(int n, vs3::VSNodeRef *node, VSFrameContext *frameCtx) VS_NOEXCEPT {
    return reinterpret_cast<const vs3::VSFrameRef *>(
        api4()->getFrameFilter(n, reinterpret_cast<VSNode *>(node), frameCtx));
}

static void VS_CC v3RequestFrameFilter(int n, vs3::VSNodeRef *node, VSFrameContext *frameCtx) VS_NOEXCEPT {
    api4()->requestFrameFilter(n, reinterpret_cast<VSNode *>(node), frameCtx);
}

static void VS_CC v3QueryCompletedFrame(vs3::VSNodeRef **node, int *n, VSFrameContext *frameCtx) VS_NOEXCEPT {
    (void)frameCtx;
    if (node) *node = nullptr;
    if (n) *n = -1;
}

static void VS_CC v3ReleaseFrameEarly(vs3::VSNodeRef *node, int n, VSFrameContext *frameCtx) VS_NOEXCEPT {
    api4()->releaseFrameEarly(reinterpret_cast<VSNode *>(node), n, frameCtx);
}

static int VS_CC v3GetStride(const vs3::VSFrameRef *f, int plane) VS_NOEXCEPT {
    return static_cast<int>(api4()->getStride(reinterpret_cast<const VSFrame *>(f), plane));
}

static const uint8_t *VS_CC v3GetReadPtr(const vs3::VSFrameRef *f, int plane) VS_NOEXCEPT {
    return api4()->getReadPtr(reinterpret_cast<const VSFrame *>(f), plane);
}

static uint8_t *VS_CC v3GetWritePtr(vs3::VSFrameRef *f, int plane) VS_NOEXCEPT {
    return api4()->getWritePtr(reinterpret_cast<VSFrame *>(f), plane);
}

struct FuncWrap {
    vs3::VSPublicFunction func;
    void *userData;
    vs3::VSFreeFuncData freeData;
};

static void VS_CC v4FuncThunk(const VSMap *in, VSMap *out, void *userData, VSCore *core, const VSAPI *vsapi) VS_NOEXCEPT {
    captureApi4(core, vsapi);
    auto *w = static_cast<FuncWrap *>(userData);
    CreateContextGuard guard;
    w->func(in, out, w->userData, core, &g_vsapi3);
}

static void VS_CC v4FuncFree(void *userData) VS_NOEXCEPT {
    auto *w = static_cast<FuncWrap *>(userData);
    if (w->freeData) {
        w->freeData(w->userData);
    }
    delete w;
}

static vs3::VSFuncRef *VS_CC v3CreateFunc(
    vs3::VSPublicFunction func, void *userData, vs3::VSFreeFuncData freeData, VSCore *core, const vs3::VSAPI *vsapi) VS_NOEXCEPT
{
    (void)vsapi;
    auto *w = new FuncWrap{func, userData, freeData};
    return reinterpret_cast<vs3::VSFuncRef *>(api4()->createFunction(&v4FuncThunk, w, &v4FuncFree, core));
}

static void VS_CC v3CallFunc(vs3::VSFuncRef *func, const VSMap *in, VSMap *out, VSCore *core, const vs3::VSAPI *vsapi) VS_NOEXCEPT {
    (void)core;
    (void)vsapi;
    api4()->callFunction(reinterpret_cast<VSFunction *>(func), in, out);
}

static VSMap *VS_CC v3CreateMap(void) VS_NOEXCEPT {
    return api4()->createMap();
}

static void VS_CC v3FreeMap(VSMap *map) VS_NOEXCEPT {
    api4()->freeMap(map);
}

static void VS_CC v3ClearMap(VSMap *map) VS_NOEXCEPT {
    api4()->clearMap(map);
}

static const vs3::VSVideoInfo *VS_CC v3GetVideoInfo(vs3::VSNodeRef *node) VS_NOEXCEPT {
    // Some API 3 plugins ask for an optional clip's info before checking
    // whether they got one: BilateralGPU calls getVideoInfo(ref) right after
    // propGetNode("ref") returned NULL, and only then tests ref. API 4's
    // getVideoInfo(NULL) does not check, and returns an address just past
    // NULL, which crashed in toV3Format. Answer NULL for NULL instead.
    if (!node) return nullptr;
    VSNode *n = reinterpret_cast<VSNode *>(node);
    const ::VSVideoInfo *v4 = api4()->getVideoInfo(n);
    if (!v4) return nullptr;
    const vs3::VSFormat *fmt3 = toV3Format(&v4->format);
    constexpr int v3Flags = vs3::nfNoCache | vs3::nfIsCache;

    std::lock_guard<std::mutex> lock(g_stateMutex);
    auto &slot = g_nodeInfoCache[n];
    if (!slot) {
        slot = std::make_unique<vs3::VSVideoInfo>();
        slot->format = fmt3;
        slot->fpsNum = v4->fpsNum;
        slot->fpsDen = v4->fpsDen;
        slot->width = v4->width;
        slot->height = v4->height;
        slot->numFrames = v4->numFrames;
        slot->flags = v3Flags;
    } else if (slot->format != fmt3 || slot->fpsNum != v4->fpsNum || slot->fpsDen != v4->fpsDen ||
               slot->width != v4->width || slot->height != v4->height ||
               slot->numFrames != v4->numFrames || slot->flags != v3Flags) {
        slot->format = fmt3;
        slot->fpsNum = v4->fpsNum;
        slot->fpsDen = v4->fpsDen;
        slot->width = v4->width;
        slot->height = v4->height;
        slot->numFrames = v4->numFrames;
        slot->flags = v3Flags;
    }
    return slot.get();
}

static void VS_CC v3SetVideoInfo(const vs3::VSVideoInfo *vi, int numOutputs, vs3::VSNode *node) VS_NOEXCEPT {
    if (!vi || numOutputs <= 0 || !node) return;
    auto *state = reinterpret_cast<SharedFilterState *>(node);
    state->v3vis.assign(vi, vi + numOutputs);
    state->hasVi = true;
}

static const vs3::VSFormat *VS_CC v3GetFrameFormat(const vs3::VSFrameRef *f) VS_NOEXCEPT {
    return toV3Format(api4()->getVideoFrameFormat(reinterpret_cast<const VSFrame *>(f)));
}

static int VS_CC v3GetFrameWidth(const vs3::VSFrameRef *f, int plane) VS_NOEXCEPT {
    return api4()->getFrameWidth(reinterpret_cast<const VSFrame *>(f), plane);
}

static int VS_CC v3GetFrameHeight(const vs3::VSFrameRef *f, int plane) VS_NOEXCEPT {
    return api4()->getFrameHeight(reinterpret_cast<const VSFrame *>(f), plane);
}

static const VSMap *VS_CC v3GetFramePropsRO(const vs3::VSFrameRef *f) VS_NOEXCEPT {
    return api4()->getFramePropertiesRO(reinterpret_cast<const VSFrame *>(f));
}

static VSMap *VS_CC v3GetFramePropsRW(vs3::VSFrameRef *f) VS_NOEXCEPT {
    return api4()->getFramePropertiesRW(reinterpret_cast<VSFrame *>(f));
}

static int VS_CC v3PropNumKeys(const VSMap *map) VS_NOEXCEPT {
    return api4()->mapNumKeys(map);
}

static const char *VS_CC v3PropGetKey(const VSMap *map, int index) VS_NOEXCEPT {
    return api4()->mapGetKey(map, index);
}

static int VS_CC v3PropNumElements(const VSMap *map, const char *key) VS_NOEXCEPT {
    return api4()->mapNumElements(map, key);
}

static char VS_CC v3PropGetType(const VSMap *map, const char *key) VS_NOEXCEPT {
    switch (api4()->mapGetType(map, key)) {
        case ::ptInt: return vs3::ptInt;
        case ::ptFloat: return vs3::ptFloat;
        case ::ptData: return vs3::ptData;
        case ::ptVideoNode: return vs3::ptNode;
        case ::ptVideoFrame: return vs3::ptFrame;
        case ::ptFunction: return vs3::ptFunction;
        default: return vs3::ptUnset;
    }
}

static int64_t VS_CC v3PropGetInt(const VSMap *map, const char *key, int index, int *error) VS_NOEXCEPT {
    int localErr = 0;
    int *errPtr = error ? error : &localErr;
    int64_t r = api4()->mapGetInt(map, key, index, errPtr);
    normalizeV3PropError(error);
    return r;
}

static double VS_CC v3PropGetFloat(const VSMap *map, const char *key, int index, int *error) VS_NOEXCEPT {
    int localErr = 0;
    int *errPtr = error ? error : &localErr;
    double r = api4()->mapGetFloat(map, key, index, errPtr);
    normalizeV3PropError(error);
    return r;
}

static const char *VS_CC v3PropGetData(const VSMap *map, const char *key, int index, int *error) VS_NOEXCEPT {
    int localErr = 0;
    int *errPtr = error ? error : &localErr;
    const char *r = api4()->mapGetData(map, key, index, errPtr);
    normalizeV3PropError(error);
    return r;
}

static int VS_CC v3PropGetDataSize(const VSMap *map, const char *key, int index, int *error) VS_NOEXCEPT {
    int localErr = 0;
    int *errPtr = error ? error : &localErr;
    int r = api4()->mapGetDataSize(map, key, index, errPtr);
    normalizeV3PropError(error);
    return r;
}

static vs3::VSNodeRef *VS_CC v3PropGetNode(const VSMap *map, const char *key, int index, int *error) VS_NOEXCEPT {
    int localErr = 0;
    int *errPtr = error ? error : &localErr;
    VSNode *n = api4()->mapGetNode(map, key, index, errPtr);
    normalizeV3PropError(error);
    recordLiveNode(n);
    return reinterpret_cast<vs3::VSNodeRef *>(n);
}

static const vs3::VSFrameRef *VS_CC v3PropGetFrame(const VSMap *map, const char *key, int index, int *error) VS_NOEXCEPT {
    int localErr = 0;
    int *errPtr = error ? error : &localErr;
    const VSFrame *f = api4()->mapGetFrame(map, key, index, errPtr);
    normalizeV3PropError(error);
    return reinterpret_cast<const vs3::VSFrameRef *>(f);
}

static vs3::VSFuncRef *VS_CC v3PropGetFunc(const VSMap *map, const char *key, int index, int *error) VS_NOEXCEPT {
    int localErr = 0;
    int *errPtr = error ? error : &localErr;
    VSFunction *fn = api4()->mapGetFunction(map, key, index, errPtr);
    normalizeV3PropError(error);
    return reinterpret_cast<vs3::VSFuncRef *>(fn);
}

static int VS_CC v3PropDeleteKey(VSMap *map, const char *key) VS_NOEXCEPT {
    return api4()->mapDeleteKey(map, key);
}

static int VS_CC v3PropSetInt(VSMap *map, const char *key, int64_t i, int append) VS_NOEXCEPT {
    const VSAPI *v4 = api4();
    if (append == vs3::paTouch) return v3PropTouch(v4, map, key, ::ptInt);
    return v4->mapSetInt(map, key, i, append);
}

static int VS_CC v3PropSetFloat(VSMap *map, const char *key, double d, int append) VS_NOEXCEPT {
    const VSAPI *v4 = api4();
    if (append == vs3::paTouch) return v3PropTouch(v4, map, key, ::ptFloat);
    return v4->mapSetFloat(map, key, d, append);
}

static int VS_CC v3PropSetData(VSMap *map, const char *key, const char *data, int size, int append) VS_NOEXCEPT {
    const VSAPI *v4 = api4();
    if (append == vs3::paTouch) return v3PropTouch(v4, map, key, ::ptData);
    return v4->mapSetData(map, key, data, size, dtUnknown, append);
}

static int VS_CC v3PropSetNode(VSMap *map, const char *key, vs3::VSNodeRef *node, int append) VS_NOEXCEPT {
    const VSAPI *v4 = api4();
    if (append == vs3::paTouch) return v3PropTouch(v4, map, key, ::ptVideoNode);
    return v4->mapSetNode(map, key, reinterpret_cast<VSNode *>(node), append);
}

static int VS_CC v3PropSetFrame(VSMap *map, const char *key, const vs3::VSFrameRef *f, int append) VS_NOEXCEPT {
    const VSAPI *v4 = api4();
    if (append == vs3::paTouch) return v3PropTouch(v4, map, key, ::ptVideoFrame);
    return v4->mapSetFrame(map, key, reinterpret_cast<const VSFrame *>(f), append);
}

static int VS_CC v3PropSetFunc(VSMap *map, const char *key, vs3::VSFuncRef *func, int append) VS_NOEXCEPT {
    const VSAPI *v4 = api4();
    if (append == vs3::paTouch) return v3PropTouch(v4, map, key, ::ptFunction);
    return v4->mapSetFunction(map, key, reinterpret_cast<VSFunction *>(func), append);
}

static int64_t VS_CC v3SetMaxCacheSize(int64_t bytes, VSCore *core) VS_NOEXCEPT {
    return api4()->setMaxCacheSize(bytes, core);
}

static int VS_CC v3GetOutputIndex(VSFrameContext *frameCtx) VS_NOEXCEPT {
    (void)frameCtx;
    return t_outputIndex;
}

static void VS_CC v3LogMessage(int msgType, const char *msg) VS_NOEXCEPT {
    const VSAPI *v4 = api4();
    VSCore *core = g_lastCore.load(std::memory_order_relaxed);
    if (v4 && core) {
        int v4Type = ::mtWarning;
        switch (msgType) {
            case vs3::mtDebug: v4Type = ::mtDebug; break;
            case vs3::mtWarning: v4Type = ::mtWarning; break;
            case vs3::mtCritical: v4Type = ::mtCritical; break;
            case vs3::mtFatal: v4Type = ::mtFatal; break;
            default: break;
        }
        v4->logMessage(v4Type, msg ? msg : "", core);
    } else if (msg) {
        std::fprintf(stderr, "%s\n", msg);
    }
}

struct LogWrap {
    vs3::VSMessageHandler handler;
    vs3::VSMessageHandlerFree freeFn;
    void *userData;
};

static void VS_CC v4LogThunk(int msgType, const char *msg, void *userData) VS_NOEXCEPT {
    auto *w = static_cast<LogWrap *>(userData);
    int v3Type = vs3::mtWarning;
    switch (msgType) {
        case ::mtDebug: v3Type = vs3::mtDebug; break;
        case ::mtInformation:
        case ::mtWarning: v3Type = vs3::mtWarning; break;
        case ::mtCritical: v3Type = vs3::mtCritical; break;
        case ::mtFatal: v3Type = vs3::mtFatal; break;
        default: break;
    }
    w->handler(v3Type, msg, w->userData);
}

static void VS_CC v4LogFree(void *userData) VS_NOEXCEPT {
    auto *w = static_cast<LogWrap *>(userData);
    if (w->freeFn) w->freeFn(w->userData);
    delete w;
}

static int VS_CC v3AddMessageHandler(vs3::VSMessageHandler handler, vs3::VSMessageHandlerFree freeFn, void *userData) VS_NOEXCEPT {
    const VSAPI *v4 = api4();
    VSCore *core = g_lastCore.load(std::memory_order_relaxed);
    if (!v4 || !core || !handler) return -1;
    auto *w = new LogWrap{handler, freeFn, userData};
    VSLogHandle *handle = v4->addLogHandler(&v4LogThunk, &v4LogFree, w, core);
    std::lock_guard<std::mutex> lock(g_logMutex);
    int id = g_nextLogId++;
    g_logHandles[id] = {handle, core};
    return id;
}

static int VS_CC v3RemoveMessageHandler(int id) VS_NOEXCEPT {
    VSLogHandle *handle = nullptr;
    VSCore *core = nullptr;
    {
        std::lock_guard<std::mutex> lock(g_logMutex);
        auto it = g_logHandles.find(id);
        if (it == g_logHandles.end()) return 0;
        handle = it->second.first;
        core = it->second.second;
        g_logHandles.erase(it);
        if (id == g_legacyLogId) {
            g_legacyLogId = -1;
        }
    }
    const VSAPI *v4 = api4();
    return (v4 && core && handle) ? v4->removeLogHandler(handle, core) : 0;
}

static void VS_CC v3SetMessageHandler(vs3::VSMessageHandler handler, void *userData) VS_NOEXCEPT {
    int prevId = -1;
    {
        std::lock_guard<std::mutex> lock(g_logMutex);
        prevId = g_legacyLogId;
        g_legacyLogId = -1;
    }
    if (prevId >= 0) {
        v3RemoveMessageHandler(prevId);
    }
    if (handler) {
        int newId = v3AddMessageHandler(handler, nullptr, userData);
        std::lock_guard<std::mutex> lock(g_logMutex);
        g_legacyLogId = newId;
    }
}

static int VS_CC v3SetThreadCount(int threads, VSCore *core) VS_NOEXCEPT {
    return api4()->setThreadCount(threads, core);
}

static const char *VS_CC v3GetPluginPath(const VSPlugin *plugin) VS_NOEXCEPT {
    const VSAPI *v4 = api4();
    const char *rawPath = v4 ? v4->getPluginPath(plugin) : nullptr;
    const std::string key = normalizePluginPathKey(rawPath);
    if (!key.empty()) {
        std::lock_guard<std::mutex> lock(g_stateMutex);
        auto it = g_pluginTargetByShimPath.find(key);
        if (it != g_pluginTargetByShimPath.end()) {
            return it->second.c_str();
        }
    }
    return rawPath;
}

static const int64_t *VS_CC v3PropGetIntArray(const VSMap *map, const char *key, int *error) VS_NOEXCEPT {
    int localErr = 0;
    int *errPtr = error ? error : &localErr;
    const int64_t *r = api4()->mapGetIntArray(map, key, errPtr);
    normalizeV3PropError(error);
    return r;
}

static const double *VS_CC v3PropGetFloatArray(const VSMap *map, const char *key, int *error) VS_NOEXCEPT {
    int localErr = 0;
    int *errPtr = error ? error : &localErr;
    const double *r = api4()->mapGetFloatArray(map, key, errPtr);
    normalizeV3PropError(error);
    return r;
}

static int VS_CC v3PropSetIntArray(VSMap *map, const char *key, const int64_t *i, int size) VS_NOEXCEPT {
    return api4()->mapSetIntArray(map, key, i, size);
}

static int VS_CC v3PropSetFloatArray(VSMap *map, const char *key, const double *d, int size) VS_NOEXCEPT {
    return api4()->mapSetFloatArray(map, key, d, size);
}

// Vapourkit matches "API 3 plugin in use: <namespace>" in vspipe and preview
// output (electron/api3UseWarning.ts). Keep the wording in step with it.
static void VS_CC warnTrackerLog(int, const char *, void *) VS_NOEXCEPT {}

// A log handler's free runs when its core is destroyed, which forgets the
// core's warnings before a later core can be allocated at the same address.
static void VS_CC warnTrackerCoreFreed(void *userData) VS_NOEXCEPT {
    auto *core = static_cast<VSCore *>(userData);
    std::lock_guard<std::mutex> lock(g_stateMutex);
    for (auto it = g_warnedApi3Uses.lower_bound({core, std::string()});
         it != g_warnedApi3Uses.end() && it->first == core;) {
        it = g_warnedApi3Uses.erase(it);
    }
}

static void warnApi3Use(const RegisteredFunc *reg, VSCore *core, const VSAPI *vsapi) noexcept {
    if (!vsapi || !core || reg->pluginNamespace.empty()) return;
    bool firstForCore = false;
    {
        std::lock_guard<std::mutex> lock(g_stateMutex);
        // The empty namespace marks a core whose free is already being watched.
        firstForCore = g_warnedApi3Uses.emplace(core, std::string()).second;
        if (!g_warnedApi3Uses.emplace(core, reg->pluginNamespace).second) return;
    }
    if (firstForCore) {
        vsapi->addLogHandler(&warnTrackerLog, &warnTrackerCoreFreed, core, core);
    }
    std::string msg = "API 3 plugin in use: " + reg->pluginNamespace;
    if (!reg->pluginName.empty()) msg += " (" + reg->pluginName + ")";
    msg += ". It runs through Vapourkit's compatibility bridge and may not work correctly;"
           " an API 4 build of the plugin is safer.";
    vsapi->logMessage(::mtWarning, msg.c_str(), core);
}

static void VS_CC bridgePublicFunction(const VSMap *in, VSMap *out, void *userData, VSCore *core, const VSAPI *vsapi) VS_NOEXCEPT {
    captureApi4(core, vsapi);
    auto *reg = static_cast<RegisteredFunc *>(userData);
    warnApi3Use(reg, core, vsapi);
    CreateContextGuard guard;
    reg->func(in, out, reg->userData, core, &g_vsapi3);
}

static void VS_CC bridgeConfigPlugin(
    const char *identifier, const char *defaultNamespace, const char *name,
    int apiVersion, int readonly, VSPlugin *plugin) VS_NOEXCEPT
{
    (void)apiVersion;
    if (!t_initCtx || !t_initCtx->vspapi) return;
    t_initCtx->configured = true;
    t_initCtx->pluginNamespace = defaultNamespace ? defaultNamespace : "";
    t_initCtx->pluginName = name ? name : "";
    if (identifier && *identifier) {
        std::lock_guard<std::mutex> lock(g_stateMutex);
        g_api3PluginIds.insert(identifier);
    }
    t_initCtx->vspapi->configPlugin(
        identifier, defaultNamespace, name,
        VS_MAKE_VERSION(1, 0), VS_MAKE_VERSION(4, 0),
        readonly ? 0 : pcModifiable,
        plugin ? plugin : t_initCtx->plugin);
}

static void VS_CC bridgeRegisterFunction(
    const char *name, const char *args, vs3::VSPublicFunction argsFunc, void *functionData, VSPlugin *plugin) VS_NOEXCEPT
{
    if (!t_initCtx || !t_initCtx->vspapi || !name || !argsFunc) return;
    const std::string v4Args = translateV3ArgsToV4(args);
    RegisteredFunc *reg = nullptr;
    {
        std::lock_guard<std::mutex> lock(g_stateMutex);
        g_registeredFuncs.push_back(std::make_unique<RegisteredFunc>(
            RegisteredFunc{argsFunc, functionData, t_initCtx->pluginNamespace, t_initCtx->pluginName}));
        reg = g_registeredFuncs.back().get();
    }
    t_initCtx->vspapi->registerFunction(
        name, v4Args.c_str(), "any", &bridgePublicFunction, reg, plugin ? plugin : t_initCtx->plugin);
}

static void VS_CC v3RegisterFunction(
    const char *name, const char *args, vs3::VSPublicFunction argsFunc, void *functionData, VSPlugin *plugin) VS_NOEXCEPT
{
    if (!name || !argsFunc || !plugin) return;
    const std::string v4Args = translateV3ArgsToV4(args);
    const VSAPI *v4 = api4();
    const char *ns = v4 ? v4->getPluginNamespace(plugin) : nullptr;
    const char *pluginName = v4 ? v4->getPluginName(plugin) : nullptr;
    RegisteredFunc *reg = nullptr;
    {
        std::lock_guard<std::mutex> lock(g_stateMutex);
        g_registeredFuncs.push_back(std::make_unique<RegisteredFunc>(
            RegisteredFunc{argsFunc, functionData, ns ? ns : "", pluginName ? pluginName : ""}));
        reg = g_registeredFuncs.back().get();
    }
    api4()->registerFunction(name, v4Args.c_str(), "any", &bridgePublicFunction, reg, plugin);
}

const vs3::VSAPI g_vsapi3 = {
    &v3CreateCore,
    &v3FreeCore,
    &v3GetCoreInfo,

    &v3CloneFrameRef,
    &v3CloneNodeRef,
    &v3CloneFuncRef,

    &v3FreeFrame,
    &v3FreeNode,
    &v3FreeFunc,

    &v3NewVideoFrame,
    &v3CopyFrame,
    &v3CopyFrameProps,

    &v3RegisterFunction,
    &v3GetPluginById,
    &v3GetPluginByNs,
    &v3GetPlugins,
    &v3GetFunctions,
    &v3CreateFilter,
    &v3SetError,
    &v3GetError,
    &v3SetFilterError,
    &v3Invoke,

    &v3GetFormatPreset,
    &v3RegisterFormat,

    &v3GetFrame,
    &v3GetFrameAsync,
    &v3GetFrameFilter,
    &v3RequestFrameFilter,
    &v3QueryCompletedFrame,
    &v3ReleaseFrameEarly,

    &v3GetStride,
    &v3GetReadPtr,
    &v3GetWritePtr,

    &v3CreateFunc,
    &v3CallFunc,

    &v3CreateMap,
    &v3FreeMap,
    &v3ClearMap,

    &v3GetVideoInfo,
    &v3SetVideoInfo,
    &v3GetFrameFormat,
    &v3GetFrameWidth,
    &v3GetFrameHeight,
    &v3GetFramePropsRO,
    &v3GetFramePropsRW,

    &v3PropNumKeys,
    &v3PropGetKey,
    &v3PropNumElements,
    &v3PropGetType,

    &v3PropGetInt,
    &v3PropGetFloat,
    &v3PropGetData,
    &v3PropGetDataSize,
    &v3PropGetNode,
    &v3PropGetFrame,
    &v3PropGetFunc,

    &v3PropDeleteKey,
    &v3PropSetInt,
    &v3PropSetFloat,
    &v3PropSetData,
    &v3PropSetNode,
    &v3PropSetFrame,
    &v3PropSetFunc,

    &v3SetMaxCacheSize,
    &v3GetOutputIndex,
    &v3NewVideoFrame2,

    &v3SetMessageHandler,
    &v3SetThreadCount,
    &v3GetPluginPath,

    &v3PropGetIntArray,
    &v3PropGetFloatArray,
    &v3PropSetIntArray,
    &v3PropSetFloatArray,

    &v3LogMessage,
    &v3AddMessageHandler,
    &v3RemoveMessageHandler,
    &v3GetCoreInfo2
};

// Verify VSAPI3 struct layout matches R79 VapourSynth.h (77 pointers)
static_assert(sizeof(vs3::VSAPI) == 77 * sizeof(void *), "vs3::VSAPI pointer count mismatch");

// ---------------------------------------------------------------------------
// Target resolution & dynamic loading
// ---------------------------------------------------------------------------

std::filesystem::path resolveTargetPath(const std::filesystem::path &shimPath) {
    std::filesystem::path sidecar = shimPath;
    sidecar.replace_extension(".api3target");
    std::error_code ec;
    if (std::filesystem::is_regular_file(sidecar, ec)) {
        std::ifstream in(sidecar, std::ios::binary);
        std::string line;
        if (std::getline(in, line)) {
            while (!line.empty() && (line.back() == '\r' || line.back() == '\n' || line.back() == ' ' || line.back() == '\t')) {
                line.pop_back();
            }
            if (!line.empty()) {
                std::filesystem::path rel = pathFromUtf8(line);
                return rel.is_absolute() ? rel : (shimPath.parent_path() / rel).lexically_normal();
            }
        }
    }
    return shimPath.parent_path() / "targets" / shimPath.filename();
}

} // namespace

VS_BRIDGE_API const char *VS_CC vs_api3_bridge_version(void) VS_NOEXCEPT {
    return "1.0.0";
}

VS_BRIDGE_API void VS_CC vs_api3_bridge_init_shim(
    VSPlugin *plugin,
    const VSPLUGINAPI *vspapi,
    const char *shimPathUtf8) VS_NOEXCEPT
{
    if (!plugin || !vspapi || !shimPathUtf8 || !*shimPathUtf8) {
        return;
    }

    const std::filesystem::path shimPath = pathFromUtf8(shimPathUtf8);
    const std::filesystem::path targetPath = resolveTargetPath(shimPath);
    const std::string targetUtf8 = pathToUtf8(targetPath);

    std::error_code ec;
    if (!std::filesystem::is_regular_file(targetPath, ec)) {
        std::fprintf(stderr, "vs_api3_bridge: missing API3 target for %s (expected %s)\n",
                     shimPathUtf8, targetUtf8.c_str());
        return;
    }

    vs3::VSInitPlugin init3 = nullptr;

#ifdef _WIN32
    const std::filesystem::path shimDir = shimPath.parent_path();
    const std::filesystem::path pluginsRoot = shimDir.parent_path();
    const std::filesystem::path targetDir = targetPath.parent_path();

    AddDllDirectory(pluginsRoot.c_str());
    AddDllDirectory(shimDir.c_str());
    AddDllDirectory(targetDir.c_str());

    HMODULE hMod = LoadLibraryExW(
        targetPath.c_str(), nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
    if (!hMod) {
        hMod = LoadLibraryExW(targetPath.c_str(), nullptr, LOAD_WITH_ALTERED_SEARCH_PATH);
    }
    if (!hMod) {
        std::fprintf(stderr, "vs_api3_bridge: LoadLibrary failed for %s (winerr=%lu)\n",
                     targetUtf8.c_str(), static_cast<unsigned long>(GetLastError()));
        return;
    }
    init3 = reinterpret_cast<vs3::VSInitPlugin>(GetProcAddress(hMod, "VapourSynthPluginInit"));
    if (!init3) {
        init3 = reinterpret_cast<vs3::VSInitPlugin>(GetProcAddress(hMod, "_VapourSynthPluginInit@12"));
    }
#else
    void *hMod = dlopen(targetPath.c_str(), RTLD_NOW | RTLD_LOCAL);
    if (!hMod) {
        std::fprintf(stderr, "vs_api3_bridge: dlopen failed for %s: %s\n", targetUtf8.c_str(), dlerror());
        return;
    }
    init3 = reinterpret_cast<vs3::VSInitPlugin>(dlsym(hMod, "VapourSynthPluginInit"));
#endif

    if (!init3) {
        std::fprintf(stderr, "vs_api3_bridge: VapourSynthPluginInit entry point not found in %s\n", targetUtf8.c_str());
        return;
    }

    {
        std::lock_guard<std::mutex> lock(g_stateMutex);
        const std::string shimKey = normalizePluginPathKey(shimPathUtf8);
        if (!shimKey.empty()) {
            g_pluginTargetByShimPath[shimKey] = targetUtf8;
        }
    }

    InitContext ctx{plugin, vspapi, targetUtf8, false, {}, {}};
    InitContext *prevCtx = t_initCtx;
    t_initCtx = &ctx;
    init3(&bridgeConfigPlugin, &bridgeRegisterFunction, plugin);
    t_initCtx = prevCtx;
}
