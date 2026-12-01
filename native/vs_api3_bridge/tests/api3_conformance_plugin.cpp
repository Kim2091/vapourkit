#include "VapourSynth_R79.h"

#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <string>
#include <vector>

// Pure VapourSynth API 3 conformance test plugin.
// Compiled ONLY against unmodified VapourSynth R79 header (VapourSynth_R79.h)
// without linking to vs_api3_bridge, to verify binary & semantic compatibility
// when loaded under VapourSynth R82 via vs_api3_bridge.

namespace {

std::atomic<int> g_filterFreeCount{0};
std::atomic<int> g_multiOutFreeCount{0};
std::atomic<int> g_funcDataFreeCount{0};

std::mutex g_linearMutex;
std::vector<int> g_linearSeqRequests;

static void VS_CC failMap(VSMap *out, const VSAPI *vsapi, const std::string &msg) {
    vsapi->setError(out, msg.c_str());
}

// ---------------------------------------------------------------------------
// 1. DynamicPing + MetaInfo + GetCounters + Formats + MapAndProps
// ---------------------------------------------------------------------------

static void VS_CC dynamicPingCreate(const VSMap *in, VSMap *out, void *userData, VSCore *core, const VSAPI *vsapi) {
    (void)core;
    int err = 0;
    int64_t x = vsapi->propGetInt(in, "x", 0, &err);
    if (err) x = 0;
    int64_t bias = userData ? *reinterpret_cast<int *>(userData) : 0;
    vsapi->propSetInt(out, "ok", 1, paReplace);
    vsapi->propSetInt(out, "value", x + bias, paReplace);
}

static int g_pingBias = 42;

static void VS_CC metaInfoCreate(const VSMap *in, VSMap *out, void *userData, VSCore *core, const VSAPI *vsapi) {
    (void)in;
    (void)userData;

    // Repeated getCoreInfo calls must keep pointer stability & return valid fields
    const VSCoreInfo *ci1 = vsapi->getCoreInfo(core);
    const VSCoreInfo *ci2 = vsapi->getCoreInfo(core);
    const VSCoreInfo *ci3 = vsapi->getCoreInfo(core);
    const VSCoreInfo *ci4 = vsapi->getCoreInfo(core);
    if (!ci1 || !ci2 || !ci3 || !ci4) {
        return failMap(out, vsapi, "getCoreInfo returned null");
    }
    if (ci1->versionString != ci2->versionString || ci2->versionString != ci3->versionString ||
        ci3->versionString != ci4->versionString) {
        return failMap(out, vsapi, "getCoreInfo versionString pointer changed across calls");
    }
    if (ci1->api != VAPOURSYNTH_API_VERSION) {
        return failMap(out, vsapi, "getCoreInfo api != VS3_API_VERSION");
    }

    VSCoreInfo ciCopy{};
    vsapi->getCoreInfo2(core, &ciCopy);
    if (!ciCopy.versionString || std::strcmp(ciCopy.versionString, ci1->versionString) != 0) {
        return failMap(out, vsapi, "getCoreInfo2 versionString mismatch");
    }
    if (ciCopy.core != ci1->core || ciCopy.api != VAPOURSYNTH_API_VERSION) {
        return failMap(out, vsapi, "getCoreInfo2 version mismatch");
    }

    VSPlugin *stdP = vsapi->getPluginById("com.vapoursynth.std", core);
    VSPlugin *selfById = vsapi->getPluginById("com.vsapi3bridge.test", core);
    VSPlugin *selfByNs = vsapi->getPluginByNs("api3test", core);
    if (!stdP || !selfById || !selfByNs || selfById != selfByNs) {
        return failMap(out, vsapi, "getPluginById / getPluginByNs lookup failed");
    }

    VSMap *plugins = vsapi->getPlugins(core);
    bool foundSelf = false;
    bool foundStd = false;
    const int nPlugins = vsapi->propNumKeys(plugins);
    for (int i = 0; i < nPlugins; ++i) {
        const char *k = vsapi->propGetKey(plugins, i);
        int err = 0;
        const char *v = vsapi->propGetData(plugins, k, 0, &err);
        if (k && std::strncmp(k, "Plugin", 6) == 0 && v) {
            if (std::strstr(v, "api3test;com.vsapi3bridge.test;") != nullptr) foundSelf = true;
            if (std::strstr(v, "std;com.vapoursynth.std;") != nullptr) foundStd = true;
        }
    }
    vsapi->freeMap(plugins);
    if (!foundSelf || !foundStd) {
        return failMap(out, vsapi, "getPlugins missing expected entries");
    }

    VSMap *funcs = vsapi->getFunctions(selfById);
    const char *metaEntry = vsapi->propGetData(funcs, "MetaInfo", 0, nullptr);
    if (!metaEntry || std::strstr(metaEntry, "MetaInfo;") == nullptr) {
        vsapi->freeMap(funcs);
        return failMap(out, vsapi, "getFunctions missing MetaInfo");
    }
    vsapi->freeMap(funcs);

    const char *pluginPath = vsapi->getPluginPath(selfById);
    if (!pluginPath || std::strstr(pluginPath, "api3_conformance_plugin") == nullptr ||
        std::strstr(pluginPath, "targets") == nullptr) {
        return failMap(out, vsapi, std::string("getPluginPath unexpected: ") + (pluginPath ? pluginPath : "<null>"));
    }

    // Dynamic registerFunction on non-readonly plugin
    static std::atomic<bool> dynamicRegistered{false};
    if (!dynamicRegistered.exchange(true)) {
        vsapi->registerFunction("DynamicPing", "x:int:opt;", &dynamicPingCreate, &g_pingBias, selfById);
    }

    int64_t prevCache = vsapi->setMaxCacheSize(64LL * 1024 * 1024, core);
    vsapi->setMaxCacheSize(prevCache > 0 ? prevCache : 256LL * 1024 * 1024, core);

    vsapi->propSetInt(out, "ok", 1, paReplace);
    vsapi->propSetInt(out, "core_version", ci1->core, paReplace);
    vsapi->propSetData(out, "plugin_path", pluginPath, -1, paReplace);
}

static void VS_CC formatsCreate(const VSMap *in, VSMap *out, void *userData, VSCore *core, const VSAPI *vsapi) {
    (void)in;
    (void)userData;

    const VSFormat *f1 = vsapi->getFormatPreset(pfYUV420P8, core);
    const VSFormat *f2 = vsapi->getFormatPreset(pfRGBS, core);
    const VSFormat *f3 = vsapi->getFormatPreset(pfGray16, core);
    const VSFormat *fCompat = vsapi->getFormatPreset(pfCompatBGR32, core);
    if (!f1 || f1->id != pfYUV420P8 || f1->numPlanes != 3 || f1->subSamplingW != 1 || f1->subSamplingH != 1) {
        return failMap(out, vsapi, "pfYUV420P8 preset invalid");
    }
    if (!f2 || f2->colorFamily != cmRGB || f2->sampleType != stFloat || f2->bitsPerSample != 32) {
        return failMap(out, vsapi, "pfRGBS preset invalid");
    }
    if (!f3 || f3->colorFamily != cmGray || f3->bitsPerSample != 16 || f3->numPlanes != 1) {
        return failMap(out, vsapi, "pfGray16 preset invalid");
    }
    if (fCompat != nullptr) {
        return failMap(out, vsapi, "pfCompatBGR32 should return nullptr in API4 bridge");
    }

    const VSFormat *c1 = vsapi->registerFormat(cmYUV, stInteger, 11, 1, 0, core);
    const VSFormat *c2 = vsapi->registerFormat(cmYUV, stInteger, 11, 1, 0, core);
    if (!c1 || c1 != c2 || c1->bitsPerSample != 11 || c1->bytesPerSample != 2 || c1->subSamplingW != 1 || c1->subSamplingH != 0) {
        return failMap(out, vsapi, "registerFormat identity or fields failed");
    }

    if (vsapi->registerFormat(cmGray, stInteger, 8, 1, 0, core) != nullptr) {
        return failMap(out, vsapi, "registerFormat should reject subsampled Gray");
    }
    if (vsapi->registerFormat(cmCompat, stInteger, 8, 0, 0, core) != nullptr) {
        return failMap(out, vsapi, "registerFormat should reject cmCompat");
    }

    vsapi->propSetInt(out, "ok", 1, paReplace);
    vsapi->propSetData(out, "custom_name", c1->name, -1, paReplace);
}

static void VS_CC mapAndPropsCreate(const VSMap *in, VSMap *out, void *userData, VSCore *core, const VSAPI *vsapi) {
    (void)in;
    (void)userData;
    (void)core;

    VSMap *m = vsapi->createMap();
    if (!m) return failMap(out, vsapi, "createMap returned null");

    vsapi->propSetInt(m, "i", 10, paReplace);
    vsapi->propSetInt(m, "i", 20, paAppend);
    if (vsapi->propNumElements(m, "i") != 2 || vsapi->propGetType(m, "i") != ptInt) {
        vsapi->freeMap(m);
        return failMap(out, vsapi, "propSetInt paAppend failed");
    }

    // paTouch on existing key must preserve elements, on unset key create empty key, on mismatch fail
    if (vsapi->propSetInt(m, "i", 999, paTouch) != 0 || vsapi->propNumElements(m, "i") != 2) {
        vsapi->freeMap(m);
        return failMap(out, vsapi, "paTouch on existing same-type key altered map");
    }
    if (vsapi->propSetFloat(m, "i", 1.5, paTouch) == 0) {
        vsapi->freeMap(m);
        return failMap(out, vsapi, "paTouch on mismatched type should fail");
    }
    if (vsapi->propSetInt(m, "empty_i", 0, paTouch) != 0 ||
        vsapi->propGetType(m, "empty_i") != ptInt ||
        vsapi->propNumElements(m, "empty_i") != 0) {
        vsapi->freeMap(m);
        return failMap(out, vsapi, "paTouch on unset key failed");
    }

    const int64_t arrI[3] = {7, 8, 9};
    vsapi->propSetIntArray(m, "iarr", arrI, 3);
    int err = 0;
    const int64_t *gotI = vsapi->propGetIntArray(m, "iarr", &err);
    if (err || !gotI || vsapi->propNumElements(m, "iarr") != 3 || gotI[0] != 7 || gotI[2] != 9) {
        vsapi->freeMap(m);
        return failMap(out, vsapi, "propSetIntArray/propGetIntArray failed");
    }

    const double arrF[2] = {1.25, -2.5};
    vsapi->propSetFloatArray(m, "farr", arrF, 2);
    const double *gotF = vsapi->propGetFloatArray(m, "farr", &err);
    if (err || !gotF || gotF[0] != 1.25 || gotF[1] != -2.5) {
        vsapi->freeMap(m);
        return failMap(out, vsapi, "propSetFloatArray/propGetFloatArray failed");
    }

    const char binData[5] = {'a', '\0', 'b', '\0', 'c'};
    vsapi->propSetData(m, "bin", binData, 5, paReplace);
    if (vsapi->propGetDataSize(m, "bin", 0, &err) != 5 || err) {
        vsapi->freeMap(m);
        return failMap(out, vsapi, "binary data size mismatch");
    }
    const char *gotBin = vsapi->propGetData(m, "bin", 0, &err);
    if (err || !gotBin || std::memcmp(gotBin, binData, 5) != 0) {
        vsapi->freeMap(m);
        return failMap(out, vsapi, "binary data contents mismatch");
    }

    // Error codes: peUnset, peType, peIndex, plus map-with-error normalization
    err = 0;
    vsapi->propGetInt(m, "missing", 0, &err);
    if (err != peUnset) {
        vsapi->freeMap(m);
        return failMap(out, vsapi, "expected peUnset");
    }
    err = 0;
    vsapi->propGetFloat(m, "i", 0, &err);
    if (err != peType) {
        vsapi->freeMap(m);
        return failMap(out, vsapi, "expected peType");
    }
    err = 0;
    vsapi->propGetInt(m, "i", 99, &err);
    if (err != peIndex) {
        vsapi->freeMap(m);
        return failMap(out, vsapi, "expected peIndex");
    }

    vsapi->propDeleteKey(m, "bin");
    if (vsapi->propGetType(m, "bin") != ptUnset) {
        vsapi->freeMap(m);
        return failMap(out, vsapi, "propDeleteKey failed");
    }

    vsapi->setError(m, "synthetic error");
    if (!vsapi->getError(m) || std::strcmp(vsapi->getError(m), "synthetic error") != 0) {
        vsapi->freeMap(m);
        return failMap(out, vsapi, "setError/getError failed");
    }
    err = 0;
    vsapi->propGetInt(m, "i", 0, &err);
    if (err != peUnset) {
        vsapi->freeMap(m);
        return failMap(out, vsapi, "reading from errored map should normalize to peUnset");
    }

    vsapi->clearMap(m);
    if (vsapi->propNumKeys(m) != 0 || vsapi->getError(m) != nullptr) {
        vsapi->freeMap(m);
        return failMap(out, vsapi, "clearMap did not clear keys or error");
    }

    vsapi->freeMap(m);
    vsapi->propSetInt(out, "ok", 1, paReplace);
    vsapi->propSetInt(out, "checked", 1, paReplace);
}

static void VS_CC getCountersCreate(const VSMap *in, VSMap *out, void *userData, VSCore *core, const VSAPI *vsapi) {
    (void)in;
    (void)userData;
    (void)core;
    vsapi->propSetInt(out, "filter_free", g_filterFreeCount.load(), paReplace);
    vsapi->propSetInt(out, "multi_free", g_multiOutFreeCount.load(), paReplace);
    vsapi->propSetInt(out, "func_data_free", g_funcDataFreeCount.load(), paReplace);
}

// ---------------------------------------------------------------------------
// 2. FuncTest (createFunc, cloneFuncRef, callFunc, propSetFunc, freeFunc)
// ---------------------------------------------------------------------------

struct FuncCallbackData {
    int multiplier;
};

static void VS_CC freeFuncCallbackData(void *userData) {
    delete static_cast<FuncCallbackData *>(userData);
    g_funcDataFreeCount.fetch_add(1);
}

static void VS_CC myCallbackFunc(const VSMap *in, VSMap *out, void *userData, VSCore *core, const VSAPI *vsapi) {
    auto *d = static_cast<FuncCallbackData *>(userData);
    int err = 0;
    int64_t x = vsapi->propGetInt(in, "x", 0, &err);
    VSNodeRef *clip = vsapi->propGetNode(in, "clip", 0, &err);
    VSPlugin *stdP = vsapi->getPluginById("com.vapoursynth.std", core);
    if (!clip || !stdP) {
        if (clip) vsapi->freeNode(clip);
        return failMap(out, vsapi, "myCallbackFunc missing clip/std");
    }
    VSMap *invArgs = vsapi->createMap();
    vsapi->propSetNode(invArgs, "clip", clip, paReplace);
    vsapi->propSetInt(invArgs, "value", x * d->multiplier, paReplace);
    VSMap *invOut = vsapi->invoke(stdP, "Invert", invArgs); // just invoke something trivial or Lut/Trim
    vsapi->freeMap(invArgs);
    vsapi->freeNode(clip);
    if (vsapi->getError(invOut)) {
        // Invert only takes clip; invoke Lut or Trim cleanly instead — let's use Trim
        vsapi->freeMap(invOut);
        VSMap *trimArgs = vsapi->createMap();
        VSNodeRef *clip2 = vsapi->propGetNode(in, "clip", 0, &err);
        vsapi->propSetNode(trimArgs, "clip", clip2, paReplace);
        vsapi->propSetInt(trimArgs, "first", 0, paReplace);
        vsapi->propSetInt(trimArgs, "last", 0, paReplace);
        invOut = vsapi->invoke(stdP, "Trim", trimArgs);
        vsapi->freeMap(trimArgs);
        vsapi->freeNode(clip2);
    }
    VSNodeRef *outNode = vsapi->propGetNode(invOut, "clip", 0, &err);
    vsapi->freeMap(invOut);
    if (!outNode) {
        return failMap(out, vsapi, "myCallbackFunc Trim failed");
    }
    vsapi->propSetNode(out, "clip", outNode, paReplace);
    vsapi->propSetInt(out, "scaled", x * d->multiplier, paReplace);
    vsapi->freeNode(outNode);
}

static void VS_CC funcTestCreate(const VSMap *in, VSMap *out, void *userData, VSCore *core, const VSAPI *vsapi) {
    (void)userData;
    int err = 0;
    VSNodeRef *clip = vsapi->propGetNode(in, "clip", 0, &err);
    if (!clip) return failMap(out, vsapi, "FuncTest requires clip");

    int beforeFree = g_funcDataFreeCount.load();
    auto *cbData = new FuncCallbackData{3};
    VSFuncRef *fn = vsapi->createFunc(&myCallbackFunc, cbData, &freeFuncCallbackData, core, vsapi);
    VSFuncRef *fnClone = vsapi->cloneFuncRef(fn);

    VSMap *holder = vsapi->createMap();
    vsapi->propSetFunc(holder, "f", fn, paReplace);
    if (vsapi->propGetType(holder, "f") != ptFunction) {
        vsapi->freeMap(holder);
        vsapi->freeFunc(fn);
        vsapi->freeFunc(fnClone);
        vsapi->freeNode(clip);
        return failMap(out, vsapi, "propSetFunc type mismatch");
    }
    VSFuncRef *fnFromMap = vsapi->propGetFunc(holder, "f", 0, &err);
    vsapi->freeMap(holder);

    VSMap *callIn = vsapi->createMap();
    VSMap *callOut = vsapi->createMap();
    vsapi->propSetNode(callIn, "clip", clip, paReplace);
    vsapi->propSetInt(callIn, "x", 7, paReplace);
    vsapi->callFunc(fnFromMap, callIn, callOut, core, vsapi);
    vsapi->freeMap(callIn);

    int64_t scaled = vsapi->propGetInt(callOut, "scaled", 0, &err);
    VSNodeRef *outNode = vsapi->propGetNode(callOut, "clip", 0, &err);
    vsapi->freeMap(callOut);

    vsapi->freeFunc(fn);
    vsapi->freeFunc(fnClone);
    vsapi->freeFunc(fnFromMap);
    vsapi->freeNode(clip);

    if (!outNode || scaled != 21) {
        if (outNode) vsapi->freeNode(outNode);
        return failMap(out, vsapi, "callFunc output mismatch");
    }
    vsapi->freeNode(outNode);

    int afterFree = g_funcDataFreeCount.load();
    vsapi->propSetInt(out, "ok", 1, paReplace);
    vsapi->propSetInt(out, "scaled", scaled, paReplace);
    vsapi->propSetInt(out, "freed_delta", afterFree - beforeFree, paReplace);
}

// ---------------------------------------------------------------------------
// 3. FilterModes (tests all 4 VSFilterMode + nfNoCache + free tracking)
// ---------------------------------------------------------------------------

struct ModeFilterData {
    VSNodeRef *node = nullptr;
    VSVideoInfo vi{};
    int offset = 0;
};

static void VS_CC modeInit(VSMap *in, VSMap *out, void **instanceData, VSNode *node, VSCore *core, const VSAPI *vsapi) {
    (void)in;
    (void)out;
    (void)core;
    auto *d = static_cast<ModeFilterData *>(*instanceData);
    vsapi->setVideoInfo(&d->vi, 1, node);
}

static const VSFrameRef *VS_CC modeGetFrame(
    int n, int activationReason, void **instanceData, void **frameData, VSFrameContext *frameCtx, VSCore *core, const VSAPI *vsapi)
{
    (void)frameData;
    auto *d = static_cast<ModeFilterData *>(*instanceData);
    if (activationReason == arInitial) {
        vsapi->requestFrameFilter(n, d->node, frameCtx);
        return nullptr;
    }
    if (activationReason == arAllFramesReady) {
        const VSFrameRef *src = vsapi->getFrameFilter(n, d->node, frameCtx);
        const VSFormat *fi = d->vi.format;
        VSFrameRef *dst = vsapi->newVideoFrame(fi, d->vi.width, d->vi.height, src, core);
        for (int p = 0; p < fi->numPlanes; ++p) {
            int w = vsapi->getFrameWidth(src, p);
            int h = vsapi->getFrameHeight(src, p);
            int sStride = vsapi->getStride(src, p);
            int dStride = vsapi->getStride(dst, p);
            const uint8_t *sp = vsapi->getReadPtr(src, p);
            uint8_t *dp = vsapi->getWritePtr(dst, p);
            for (int y = 0; y < h; ++y) {
                for (int x = 0; x < w; ++x) {
                    int v = static_cast<int>(sp[x]) + (p == 0 ? d->offset : 0);
                    dp[x] = static_cast<uint8_t>(v > 255 ? 255 : (v < 0 ? 0 : v));
                }
                sp += sStride;
                dp += dStride;
            }
        }
        VSMap *props = vsapi->getFramePropsRW(dst);
        vsapi->propSetInt(props, "_BridgeModeOffset", d->offset, paReplace);
        vsapi->freeFrame(src);
        return dst;
    }
    return nullptr;
}

static void VS_CC modeFree(void *instanceData, VSCore *core, const VSAPI *vsapi) {
    (void)core;
    auto *d = static_cast<ModeFilterData *>(instanceData);
    if (d->node) vsapi->freeNode(d->node);
    delete d;
    g_filterFreeCount.fetch_add(1);
}

static void VS_CC filterModesCreate(const VSMap *in, VSMap *out, void *userData, VSCore *core, const VSAPI *vsapi) {
    (void)userData;
    int err = 0;
    VSNodeRef *clip = vsapi->propGetNode(in, "clip", 0, &err);
    int64_t modeIdx = vsapi->propGetInt(in, "mode", 0, &err);
    int64_t noCache = vsapi->propGetInt(in, "no_cache", 0, &err);
    if (err) noCache = 0;

    int modes[4] = {fmParallel, fmParallelRequests, fmUnordered, fmSerial};
    if (!clip || modeIdx < 0 || modeIdx > 3) {
        if (clip) vsapi->freeNode(clip);
        return failMap(out, vsapi, "FilterModes invalid clip or mode");
    }

    auto *d = new ModeFilterData{};
    d->node = clip;
    d->vi = *vsapi->getVideoInfo(clip);
    d->offset = static_cast<int>((modeIdx + 1) * 5);

    vsapi->createFilter(
        in, out, "ModeFilter",
        &modeInit, &modeGetFrame, &modeFree,
        modes[modeIdx], noCache ? nfNoCache : 0, d, core);
}

// ---------------------------------------------------------------------------
// 4. TemporalBlend (requests n-1, n, n+1 + releaseFrameEarly)
// ---------------------------------------------------------------------------

struct TemporalData {
    VSNodeRef *node = nullptr;
    VSVideoInfo vi{};
};

static void VS_CC temporalInit(VSMap *in, VSMap *out, void **instanceData, VSNode *node, VSCore *core, const VSAPI *vsapi) {
    (void)in; (void)out; (void)core;
    auto *d = static_cast<TemporalData *>(*instanceData);
    vsapi->setVideoInfo(&d->vi, 1, node);
}

static const VSFrameRef *VS_CC temporalGetFrame(
    int n, int activationReason, void **instanceData, void **frameData, VSFrameContext *frameCtx, VSCore *core, const VSAPI *vsapi)
{
    (void)frameData;
    auto *d = static_cast<TemporalData *>(*instanceData);
    if (activationReason == arInitial) {
        vsapi->requestFrameFilter(n - 1, d->node, frameCtx);
        vsapi->requestFrameFilter(n, d->node, frameCtx);
        vsapi->requestFrameFilter(n + 1, d->node, frameCtx);
        return nullptr;
    }
    if (activationReason == arAllFramesReady) {
        const VSFrameRef *f0 = vsapi->getFrameFilter(n - 1, d->node, frameCtx);
        const VSFrameRef *f1 = vsapi->getFrameFilter(n, d->node, frameCtx);
        const VSFrameRef *f2 = vsapi->getFrameFilter(n + 1, d->node, frameCtx);
        VSFrameRef *dst = vsapi->newVideoFrame(d->vi.format, d->vi.width, d->vi.height, f1, core);

        for (int p = 0; p < d->vi.format->numPlanes; ++p) {
            int w = vsapi->getFrameWidth(dst, p);
            int h = vsapi->getFrameHeight(dst, p);
            const uint8_t *p0 = vsapi->getReadPtr(f0, p);
            const uint8_t *p1 = vsapi->getReadPtr(f1, p);
            const uint8_t *p2 = vsapi->getReadPtr(f2, p);
            uint8_t *dp = vsapi->getWritePtr(dst, p);
            int s0 = vsapi->getStride(f0, p);
            int s1 = vsapi->getStride(f1, p);
            int s2 = vsapi->getStride(f2, p);
            int ds = vsapi->getStride(dst, p);
            for (int y = 0; y < h; ++y) {
                for (int x = 0; x < w; ++x) {
                    dp[x] = static_cast<uint8_t>((static_cast<int>(p0[x]) + p1[x] + p2[x] + 1) / 3);
                }
                p0 += s0; p1 += s1; p2 += s2; dp += ds;
            }
        }
        vsapi->freeFrame(f0);
        vsapi->releaseFrameEarly(d->node, n - 1, frameCtx);
        vsapi->freeFrame(f1);
        vsapi->freeFrame(f2);
        return dst;
    }
    return nullptr;
}

static void VS_CC temporalFree(void *instanceData, VSCore *core, const VSAPI *vsapi) {
    (void)core;
    auto *d = static_cast<TemporalData *>(instanceData);
    vsapi->freeNode(d->node);
    delete d;
}

static void VS_CC temporalBlendCreate(const VSMap *in, VSMap *out, void *userData, VSCore *core, const VSAPI *vsapi) {
    (void)userData;
    int err = 0;
    VSNodeRef *clip = vsapi->propGetNode(in, "clip", 0, &err);
    if (!clip) return failMap(out, vsapi, "TemporalBlend missing clip");
    auto *d = new TemporalData{};
    d->node = clip;
    d->vi = *vsapi->getVideoInfo(clip);
    vsapi->createFilter(in, out, "TemporalBlend", &temporalInit, &temporalGetFrame, &temporalFree, fmParallel, 0, d, core);
}

// ---------------------------------------------------------------------------
// 5. MultiClipAndInvoke (clip[], hidden invoke() clip, newVideoFrame2, copyFrameProps)
// ---------------------------------------------------------------------------

struct MultiClipData {
    VSNodeRef *clipA = nullptr;
    VSNodeRef *clipB = nullptr;
    VSNodeRef *clipHidden = nullptr;
    VSVideoInfo vi{};
};

static void VS_CC multiClipInit(VSMap *in, VSMap *out, void **instanceData, VSNode *node, VSCore *core, const VSAPI *vsapi) {
    (void)in; (void)out; (void)core;
    auto *d = static_cast<MultiClipData *>(*instanceData);
    vsapi->setVideoInfo(&d->vi, 1, node);
}

static const VSFrameRef *VS_CC multiClipGetFrame(
    int n, int activationReason, void **instanceData, void **frameData, VSFrameContext *frameCtx, VSCore *core, const VSAPI *vsapi)
{
    (void)frameData;
    auto *d = static_cast<MultiClipData *>(*instanceData);
    if (activationReason == arInitial) {
        vsapi->requestFrameFilter(n, d->clipA, frameCtx);
        vsapi->requestFrameFilter(n, d->clipB, frameCtx);
        vsapi->requestFrameFilter(n, d->clipHidden, frameCtx);
        return nullptr;
    }
    if (activationReason == arAllFramesReady) {
        const VSFrameRef *fa = vsapi->getFrameFilter(n, d->clipA, frameCtx);
        const VSFrameRef *fb = vsapi->getFrameFilter(n, d->clipB, frameCtx);
        const VSFrameRef *fh = vsapi->getFrameFilter(n, d->clipHidden, frameCtx);

        // Build a frame using newVideoFrame2 (share plane 0 from fa, plane 1 from fb, new plane 2)
        const VSFrameRef *planeSrc[3] = {fa, fb, nullptr};
        int planes[3] = {0, 1, 2};
        VSFrameRef *dst = vsapi->newVideoFrame2(d->vi.format, d->vi.width, d->vi.height, planeSrc, planes, fa, core);

        // Set a stale prop on dst, copyFrameProps from fh (which deletes stale props!)
        VSMap *dstProps = vsapi->getFramePropsRW(dst);
        vsapi->propSetInt(dstProps, "_StaleProp", 999, paReplace);
        vsapi->copyFrameProps(fh, dst, core);
        vsapi->propSetInt(dstProps, "_MultiClipDone", 1, paReplace);

        // Fill plane 2 from fh plane 2
        int w2 = vsapi->getFrameWidth(dst, 2);
        int h2 = vsapi->getFrameHeight(dst, 2);
        const uint8_t *sp = vsapi->getReadPtr(fh, 2);
        uint8_t *dp = vsapi->getWritePtr(dst, 2);
        int ss = vsapi->getStride(fh, 2);
        int ds = vsapi->getStride(dst, 2);
        for (int y = 0; y < h2; ++y) {
            std::memcpy(dp, sp, static_cast<size_t>(w2));
            sp += ss; dp += ds;
        }

        // Also exercise copyFrame
        VSFrameRef *copied = vsapi->copyFrame(dst, core);
        vsapi->freeFrame(dst);
        vsapi->freeFrame(fa);
        vsapi->freeFrame(fb);
        vsapi->freeFrame(fh);
        return copied;
    }
    return nullptr;
}

static void VS_CC multiClipFree(void *instanceData, VSCore *core, const VSAPI *vsapi) {
    (void)core;
    auto *d = static_cast<MultiClipData *>(instanceData);
    vsapi->freeNode(d->clipA);
    vsapi->freeNode(d->clipB);
    vsapi->freeNode(d->clipHidden);
    delete d;
}

static void VS_CC multiClipAndInvokeCreate(const VSMap *in, VSMap *out, void *userData, VSCore *core, const VSAPI *vsapi) {
    (void)userData;
    if (vsapi->propNumElements(in, "clips") < 2) {
        return failMap(out, vsapi, "MultiClipAndInvoke requires 2 clips");
    }
    int err = 0;
    VSNodeRef *ca = vsapi->propGetNode(in, "clips", 0, &err);
    VSNodeRef *cb = vsapi->propGetNode(in, "clips", 1, &err);
    const VSVideoInfo *via = vsapi->getVideoInfo(ca);

    // Invoke std.BlankClip inside C++ without it being in `in`, testing dynamic CreateContext tracking
    VSPlugin *stdP = vsapi->getPluginById("com.vapoursynth.std", core);
    VSMap *bArgs = vsapi->createMap();
    vsapi->propSetInt(bArgs, "width", via->width, paReplace);
    vsapi->propSetInt(bArgs, "height", via->height, paReplace);
    vsapi->propSetInt(bArgs, "format", via->format->id, paReplace);
    vsapi->propSetInt(bArgs, "length", via->numFrames, paReplace);
    const double color[3] = {16.0, 128.0, 200.0};
    vsapi->propSetFloatArray(bArgs, "color", color, 3);
    VSMap *bOut = vsapi->invoke(stdP, "BlankClip", bArgs);
    vsapi->freeMap(bArgs);
    const char *bErr = bOut ? vsapi->getError(bOut) : "null map";
    std::string bErrStr = bErr ? bErr : "";
    VSNodeRef *ch = bOut ? vsapi->propGetNode(bOut, "clip", 0, &err) : nullptr;
    if (bOut) vsapi->freeMap(bOut);

    if (!ch) {
        vsapi->freeNode(ca);
        vsapi->freeNode(cb);
        return failMap(out, vsapi, "MultiClipAndInvoke internal BlankClip failed (err=" + std::to_string(err) + ", fmt=" + std::to_string(via->format->id) + "): " + bErrStr);
    }

    auto *d = new MultiClipData{ca, cb, ch, *via};
    vsapi->createFilter(in, out, "MultiClipAndInvoke", &multiClipInit, &multiClipGetFrame, &multiClipFree, fmParallel, 0, d, core);
}

// ---------------------------------------------------------------------------
// 6. LinearSource (nfMakeLinear dependency-free sequential catch-up)
// ---------------------------------------------------------------------------

struct LinearData {
    VSVideoInfo vi{};
};

static void VS_CC linearInit(VSMap *in, VSMap *out, void **instanceData, VSNode *node, VSCore *core, const VSAPI *vsapi) {
    (void)in; (void)out; (void)core;
    auto *d = static_cast<LinearData *>(*instanceData);
    vsapi->setVideoInfo(&d->vi, 1, node);
}

static const VSFrameRef *VS_CC linearGetFrame(
    int n, int activationReason, void **instanceData, void **frameData, VSFrameContext *frameCtx, VSCore *core, const VSAPI *vsapi)
{
    (void)activationReason; (void)frameData; (void)frameCtx;
    auto *d = static_cast<LinearData *>(*instanceData);

    bool seqOk = true;
    {
        std::lock_guard<std::mutex> lock(g_linearMutex);
        if (!g_linearSeqRequests.empty() && n > 0 && n <= g_linearSeqRequests.back() + 1) {
            seqOk = (g_linearSeqRequests.back() == n - 1 || std::find(g_linearSeqRequests.begin(), g_linearSeqRequests.end(), n) != g_linearSeqRequests.end());
        }
        g_linearSeqRequests.push_back(n);
    }

    VSFrameRef *dst = vsapi->newVideoFrame(d->vi.format, d->vi.width, d->vi.height, nullptr, core);
    uint8_t *dp = vsapi->getWritePtr(dst, 0);
    std::memset(dp, static_cast<uint8_t>(n & 0xFF), static_cast<size_t>(vsapi->getStride(dst, 0)) * d->vi.height);
    VSMap *props = vsapi->getFramePropsRW(dst);
    vsapi->propSetInt(props, "_FrameNum", n, paReplace);
    vsapi->propSetInt(props, "_LinearSeqOk", seqOk ? 1 : 0, paReplace);
    return dst;
}

static void VS_CC linearFree(void *instanceData, VSCore *core, const VSAPI *vsapi) {
    (void)core; (void)vsapi;
    delete static_cast<LinearData *>(instanceData);
}

static void VS_CC linearSourceCreate(const VSMap *in, VSMap *out, void *userData, VSCore *core, const VSAPI *vsapi) {
    (void)userData;
    int err = 0;
    int numFrames = static_cast<int>(vsapi->propGetInt(in, "length", 0, &err));
    if (err || numFrames <= 0) numFrames = 20;

    {
        std::lock_guard<std::mutex> lock(g_linearMutex);
        g_linearSeqRequests.clear();
    }

    auto *d = new LinearData{};
    d->vi.format = vsapi->getFormatPreset(pfGray8, core);
    d->vi.width = 32;
    d->vi.height = 32;
    d->vi.fpsNum = 24;
    d->vi.fpsDen = 1;
    d->vi.numFrames = numFrames;

    vsapi->createFilter(in, out, "LinearSource", &linearInit, &linearGetFrame, &linearFree, fmSerial, nfMakeLinear, d, core);
}

// ---------------------------------------------------------------------------
// 7. VariableClip (vi.format = nullptr, width = 0, height = 0)
// ---------------------------------------------------------------------------

struct VariableData {
    VSVideoInfo vi{};
};

static void VS_CC variableInit(VSMap *in, VSMap *out, void **instanceData, VSNode *node, VSCore *core, const VSAPI *vsapi) {
    (void)in; (void)out; (void)core;
    auto *d = static_cast<VariableData *>(*instanceData);
    vsapi->setVideoInfo(&d->vi, 1, node);
}

static const VSFrameRef *VS_CC variableGetFrame(
    int n, int activationReason, void **instanceData, void **frameData, VSFrameContext *frameCtx, VSCore *core, const VSAPI *vsapi)
{
    (void)instanceData; (void)activationReason; (void)frameData; (void)frameCtx;
    if ((n % 2) == 0) {
        const VSFormat *fmt = vsapi->getFormatPreset(pfGray8, core);
        VSFrameRef *f = vsapi->newVideoFrame(fmt, 32, 32, nullptr, core);
        std::memset(vsapi->getWritePtr(f, 0), 77, static_cast<size_t>(vsapi->getStride(f, 0)) * 32);
        return f;
    }
    const VSFormat *fmt = vsapi->getFormatPreset(pfYUV420P8, core);
    VSFrameRef *f = vsapi->newVideoFrame(fmt, 64, 48, nullptr, core);
    for (int p = 0; p < 3; ++p) {
        std::memset(vsapi->getWritePtr(f, p), static_cast<uint8_t>(100 + p * 10),
                    static_cast<size_t>(vsapi->getStride(f, p)) * vsapi->getFrameHeight(f, p));
    }
    return f;
}

static void VS_CC variableFree(void *instanceData, VSCore *core, const VSAPI *vsapi) {
    (void)core; (void)vsapi;
    delete static_cast<VariableData *>(instanceData);
}

static void VS_CC variableClipCreate(const VSMap *in, VSMap *out, void *userData, VSCore *core, const VSAPI *vsapi) {
    (void)in; (void)userData;
    auto *d = new VariableData{};
    d->vi.format = nullptr;
    d->vi.width = 0;
    d->vi.height = 0;
    d->vi.fpsNum = 30;
    d->vi.fpsDen = 1;
    d->vi.numFrames = 6;
    vsapi->createFilter(in, out, "VariableClip", &variableInit, &variableGetFrame, &variableFree, fmParallel, 0, d, core);
}

// ---------------------------------------------------------------------------
// 8. MultiOutput (setVideoInfo with numOutputs = 2 + getOutputIndex)
// ---------------------------------------------------------------------------

struct MultiOutData {
    VSNodeRef *node = nullptr;
    VSVideoInfo vis[2]{};
};

static void VS_CC multiOutInit(VSMap *in, VSMap *out, void **instanceData, VSNode *node, VSCore *core, const VSAPI *vsapi) {
    (void)in; (void)out; (void)core;
    auto *d = static_cast<MultiOutData *>(*instanceData);
    vsapi->setVideoInfo(d->vis, 2, node);
}

static const VSFrameRef *VS_CC multiOutGetFrame(
    int n, int activationReason, void **instanceData, void **frameData, VSFrameContext *frameCtx, VSCore *core, const VSAPI *vsapi)
{
    (void)frameData;
    auto *d = static_cast<MultiOutData *>(*instanceData);
    if (activationReason == arInitial) {
        vsapi->requestFrameFilter(n, d->node, frameCtx);
        return nullptr;
    }
    if (activationReason == arAllFramesReady) {
        int outIdx = vsapi->getOutputIndex(frameCtx);
        const VSFrameRef *src = vsapi->getFrameFilter(n, d->node, frameCtx);
        VSFrameRef *dst = vsapi->copyFrame(src, core);
        vsapi->freeFrame(src);

        int delta = (outIdx == 0) ? 10 : 20;
        int w = vsapi->getFrameWidth(dst, 0);
        int h = vsapi->getFrameHeight(dst, 0);
        int stride = vsapi->getStride(dst, 0);
        uint8_t *dp = vsapi->getWritePtr(dst, 0);
        for (int y = 0; y < h; ++y) {
            for (int x = 0; x < w; ++x) {
                int v = static_cast<int>(dp[x]) + delta;
                dp[x] = static_cast<uint8_t>(v > 255 ? 255 : v);
            }
            dp += stride;
        }
        VSMap *props = vsapi->getFramePropsRW(dst);
        vsapi->propSetInt(props, "_OutIdx", outIdx, paReplace);
        return dst;
    }
    return nullptr;
}

static void VS_CC multiOutFree(void *instanceData, VSCore *core, const VSAPI *vsapi) {
    (void)core;
    auto *d = static_cast<MultiOutData *>(instanceData);
    vsapi->freeNode(d->node);
    delete d;
    g_multiOutFreeCount.fetch_add(1);
}

static void VS_CC multiOutputCreate(const VSMap *in, VSMap *out, void *userData, VSCore *core, const VSAPI *vsapi) {
    (void)userData;
    int err = 0;
    VSNodeRef *clip = vsapi->propGetNode(in, "clip", 0, &err);
    if (!clip) return failMap(out, vsapi, "MultiOutput missing clip");
    const VSVideoInfo *srcVi = vsapi->getVideoInfo(clip);
    auto *d = new MultiOutData{};
    d->node = clip;
    d->vis[0] = *srcVi;
    d->vis[1] = *srcVi;
    vsapi->createFilter(in, out, "MultiOutput", &multiOutInit, &multiOutGetFrame, &multiOutFree, fmSerial, 0, d, core);
}

// ---------------------------------------------------------------------------
// 9. SyncAndAsync (getFrame + getFrameAsync in VSPublicFunction)
// ---------------------------------------------------------------------------

struct AsyncWait {
    std::mutex mtx;
    std::condition_variable cv;
    bool done = false;
    uint8_t pixel0 = 0;
    std::string error;
    const VSAPI *vsapi = nullptr;
};

static void VS_CC onAsyncFrameDone(void *userData, const VSFrameRef *f, int n, VSNodeRef *node, const char *errorMsg) {
    (void)n; (void)node;
    auto *w = static_cast<AsyncWait *>(userData);
    std::lock_guard<std::mutex> lock(w->mtx);
    if (errorMsg) {
        w->error = errorMsg;
    } else if (f) {
        w->pixel0 = w->vsapi->getReadPtr(f, 0)[0];
        w->vsapi->freeFrame(f);
    } else {
        w->error = "null frame";
    }
    w->done = true;
    w->cv.notify_one();
}

static void VS_CC syncAndAsyncCreate(const VSMap *in, VSMap *out, void *userData, VSCore *core, const VSAPI *vsapi) {
    (void)userData; (void)core;
    int err = 0;
    VSNodeRef *clip = vsapi->propGetNode(in, "clip", 0, &err);
    if (!clip) return failMap(out, vsapi, "SyncAndAsync missing clip");

    char errBuf[256]{};
    const VSFrameRef *fSync = vsapi->getFrame(0, clip, errBuf, sizeof(errBuf));
    if (!fSync) {
        vsapi->freeNode(clip);
        return failMap(out, vsapi, std::string("getFrame failed: ") + errBuf);
    }
    uint8_t syncPixel = vsapi->getReadPtr(fSync, 0)[0];
    vsapi->freeFrame(fSync);

    AsyncWait w;
    w.vsapi = vsapi;
    vsapi->getFrameAsync(0, clip, &onAsyncFrameDone, &w);
    {
        std::unique_lock<std::mutex> lock(w.mtx);
        w.cv.wait(lock, [&]() { return w.done; });
    }
    vsapi->freeNode(clip);

    if (!w.error.empty() || w.pixel0 != syncPixel) {
        return failMap(out, vsapi, "getFrameAsync mismatch: " + w.error);
    }
    vsapi->propSetInt(out, "ok", 1, paReplace);
    vsapi->propSetInt(out, "pixel", syncPixel, paReplace);
}

// ---------------------------------------------------------------------------
// 10. ErrorTest (stage 0 = VSPublicFunction, stage 1 = VSFilterInit, stage 2 = getFrame)
// ---------------------------------------------------------------------------

struct ErrorFilterData {
    VSNodeRef *node = nullptr;
    VSVideoInfo vi{};
    int stage = 0;
};

static void VS_CC errorInit(VSMap *in, VSMap *out, void **instanceData, VSNode *node, VSCore *core, const VSAPI *vsapi) {
    (void)in; (void)core;
    auto *d = static_cast<ErrorFilterData *>(*instanceData);
    if (d->stage == 1) {
        vsapi->setError(out, "intentional filter init error");
        vsapi->freeNode(d->node);
        delete d;
        *instanceData = nullptr;
        return;
    }
    vsapi->setVideoInfo(&d->vi, 1, node);
}

static const VSFrameRef *VS_CC errorGetFrame(
    int n, int activationReason, void **instanceData, void **frameData, VSFrameContext *frameCtx, VSCore *core, const VSAPI *vsapi)
{
    (void)core; (void)frameData;
    auto *d = static_cast<ErrorFilterData *>(*instanceData);
    if (activationReason == arError) {
        vsapi->setFilterError("saw arError in downstream", frameCtx);
        return nullptr;
    }
    if (activationReason == arInitial) {
        if (d->stage == 2) {
            vsapi->setFilterError("intentional getFrame error", frameCtx);
            return nullptr;
        }
        vsapi->requestFrameFilter(n, d->node, frameCtx);
        return nullptr;
    }
    if (activationReason == arAllFramesReady) {
        return vsapi->getFrameFilter(n, d->node, frameCtx);
    }
    return nullptr;
}

static void VS_CC errorFree(void *instanceData, VSCore *core, const VSAPI *vsapi) {
    (void)core;
    auto *d = static_cast<ErrorFilterData *>(instanceData);
    if (d) {
        if (d->node) vsapi->freeNode(d->node);
        delete d;
    }
}

static void VS_CC errorTestCreate(const VSMap *in, VSMap *out, void *userData, VSCore *core, const VSAPI *vsapi) {
    (void)userData;
    int err = 0;
    VSNodeRef *clip = vsapi->propGetNode(in, "clip", 0, &err);
    int stage = static_cast<int>(vsapi->propGetInt(in, "stage", 0, &err));
    if (stage == 0) {
        if (clip) vsapi->freeNode(clip);
        return failMap(out, vsapi, "intentional public function error");
    }
    if (!clip) return failMap(out, vsapi, "ErrorTest missing clip");
    auto *d = new ErrorFilterData{};
    d->node = clip;
    d->vi = *vsapi->getVideoInfo(clip);
    d->stage = stage;
    vsapi->createFilter(in, out, "ErrorTest", &errorInit, &errorGetFrame, &errorFree, fmParallel, 0, d, core);
}

// ---------------------------------------------------------------------------
// 11. LogTest (addMessageHandler, logMessage, removeMessageHandler, setMessageHandler)
// ---------------------------------------------------------------------------

struct LogCollector {
    std::mutex mtx;
    int count = 0;
    int freeCount = 0;
    bool sawMarker = false;
};

static void VS_CC onLogMsg(int msgType, const char *msg, void *userData) {
    (void)msgType;
    auto *lc = static_cast<LogCollector *>(userData);
    std::lock_guard<std::mutex> lock(lc->mtx);
    lc->count++;
    if (msg && std::strstr(msg, "API3_LOG_MARKER") != nullptr) {
        lc->sawMarker = true;
    }
}

static void VS_CC onLogFree(void *userData) {
    auto *lc = static_cast<LogCollector *>(userData);
    std::lock_guard<std::mutex> lock(lc->mtx);
    lc->freeCount++;
}

static void VS_CC logTestCreate(const VSMap *in, VSMap *out, void *userData, VSCore *core, const VSAPI *vsapi) {
    (void)in; (void)userData; (void)core;
    LogCollector lc;
    int id = vsapi->addMessageHandler(&onLogMsg, &onLogFree, &lc);
    if (id < 0) return failMap(out, vsapi, "addMessageHandler failed");
    vsapi->logMessage(mtWarning, "API3_LOG_MARKER_1");
    int removed = vsapi->removeMessageHandler(id);
    if (!removed || lc.freeCount != 1 || !lc.sawMarker) {
        return failMap(out, vsapi, "removeMessageHandler / delivery failed");
    }

    // Also test legacy setMessageHandler replacement & clear with nullptr
    LogCollector lcLegacy;
    vsapi->setMessageHandler(&onLogMsg, &lcLegacy);
    vsapi->logMessage(mtWarning, "API3_LOG_MARKER_LEGACY");
    vsapi->setMessageHandler(nullptr, nullptr);

    vsapi->propSetInt(out, "ok", 1, paReplace);
    vsapi->propSetInt(out, "legacy_saw", lcLegacy.sawMarker ? 1 : 0, paReplace);
}

} // namespace

// ---------------------------------------------------------------------------
// OptionalClipInfo: getVideoInfo on an optional clip that was not passed
// ---------------------------------------------------------------------------
// BilateralGPU asks for its optional ref clip's info before testing whether
// it got one. API 4's getVideoInfo(NULL) does not check, so the bridge must
// answer NULL for NULL instead of handing back an address just past NULL.
static void VS_CC optionalClipInfoCreate(const VSMap *in, VSMap *out, void *userData, VSCore *core, const VSAPI *vsapi) {
    int err = 0;
    VSNodeRef *ref = vsapi->propGetNode(in, "ref", 0, &err);
    const VSVideoInfo *vi = vsapi->getVideoInfo(ref);
    const bool passed = ref != nullptr;
    if (passed && !vi) {
        vsapi->freeNode(ref);
        failMap(out, vsapi, "getVideoInfo returned NULL for a real clip");
        return;
    }
    if (!passed && vi) {
        failMap(out, vsapi, "getVideoInfo(NULL) did not return NULL");
        return;
    }
    vsapi->propSetInt(out, "ok", 1, paReplace);
    vsapi->propSetInt(out, "passed", passed ? 1 : 0, paReplace);
    vsapi->propSetInt(out, "width", vi ? vi->width : 0, paReplace);
    if (ref) vsapi->freeNode(ref);
}

VS_EXTERNAL_API(void) VapourSynthPluginInit(VSConfigPlugin configFunc, VSRegisterFunction registerFunc, VSPlugin *plugin) {
    // Intentionally readonly = 0 so MetaInfo can exercise dynamic registerFunction()
    configFunc("com.vsapi3bridge.test", "api3test", "API3 Bridge Conformance Test Plugin", VAPOURSYNTH_API_VERSION, 0, plugin);
    registerFunc("MetaInfo", "", &metaInfoCreate, nullptr, plugin);
    registerFunc("Formats", "", &formatsCreate, nullptr, plugin);
    registerFunc("MapAndProps", "", &mapAndPropsCreate, nullptr, plugin);
    registerFunc("GetCounters", "", &getCountersCreate, nullptr, plugin);
    registerFunc("FuncTest", "clip:clip;", &funcTestCreate, nullptr, plugin);
    registerFunc("FilterModes", "clip:clip;mode:int;no_cache:int:opt;", &filterModesCreate, nullptr, plugin);
    registerFunc("TemporalBlend", "clip:clip;", &temporalBlendCreate, nullptr, plugin);
    registerFunc("MultiClipAndInvoke", "clips:clip[];", &multiClipAndInvokeCreate, nullptr, plugin);
    registerFunc("LinearSource", "length:int:opt;", &linearSourceCreate, nullptr, plugin);
    registerFunc("VariableClip", "", &variableClipCreate, nullptr, plugin);
    registerFunc("MultiOutput", "clip:clip;", &multiOutputCreate, nullptr, plugin);
    registerFunc("SyncAndAsync", "clip:clip;", &syncAndAsyncCreate, nullptr, plugin);
    registerFunc("ErrorTest", "clip:clip:opt;stage:int;", &errorTestCreate, nullptr, plugin);
    registerFunc("LogTest", "", &logTestCreate, nullptr, plugin);
    registerFunc("OptionalClipInfo", "ref:clip:opt;", &optionalClipInfoCreate, nullptr, plugin);
}
