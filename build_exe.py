#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""构建 SubFabric.exe: Node 22 SEA(Single Executable Application)。

产出: build/SubFabric.exe  —— 用户放进发行包根目录双击即用(内嵌 sea-launcher.cjs)。
用法: python build_exe.py
前置: 本机有 Node >= 22(用托管版 22.22.2), 需联网下载 node.exe 二进制(仅首次, 有缓存)。
"""
import json, os, re, subprocess, sys, urllib.request, shutil

ROOT = os.path.dirname(os.path.abspath(__file__))
BUILD = os.path.join(ROOT, 'build')


def find_node_exe():
    """定位 Node 可执行文件(>=22)。
    顺序: 环境变量 SUBFABRIC_NODE → PATH 上的 node → WorkBuddy 托管 Node(取最高版本)
          → 常见安装路径。避免把某台机器的绝对路径写死在仓库里。"""
    env = os.environ.get('SUBFABRIC_NODE')
    if env and os.path.exists(env):
        return env
    which = shutil.which('node')
    if which:
        return which
    base = os.path.join(os.path.expanduser('~'), '.workbuddy', 'binaries', 'node', 'versions')
    try:
        versions = sorted(
            os.listdir(base),
            key=lambda v: tuple(int(x) for x in re.findall(r'\d+', v)),
            reverse=True,
        )
        for v in versions:
            p = os.path.join(base, v, 'node.exe')
            if os.path.exists(p):
                return p
    except Exception:
        pass
    for p in (r'C:\Program Files\nodejs\node.exe', r'C:\Program Files (x86)\nodejs\node.exe'):
        if os.path.exists(p):
            return p
    sys.exit('未找到 node.exe: 请安装 Node >= 22, 或用 SUBFABRIC_NODE 环境变量指定路径')


NODE_EXE = None
LAUNCHER = os.path.join(ROOT, 'editor', 'scripts', 'sea-launcher.cjs')
OUT = os.path.join(BUILD, 'SubFabric.exe')
CACHE = os.path.join(BUILD, 'node-binary.exe')
NODE_VERSION = 'v22.22.2'
NODE_URL = f'https://nodejs.org/dist/{NODE_VERSION}/win-x64/node.exe'

# ── 图标 ──
ICON_PNG = os.path.join(BUILD, 'installer', 'logo.png')     # 源图(入库)
ICON_ICO = os.path.join(BUILD, 'installer', 'logo.ico')     # 多尺寸(gen_app_icon.py 生成, 也入库)
ICON_GEN = os.path.join(ROOT, 'editor', 'scripts', 'gen_app_icon.py')
TOOLS = os.path.join(BUILD, 'tools')
RCEDIT = os.path.join(TOOLS, 'rcedit-x64.exe')
RCEDIT_URL = 'https://github.com/electron/rcedit/releases/download/v2.0.0/rcedit-x64.exe'


def app_version():
    """从 editor/server.js 取 APP_VERSION —— 版本号只维护一处。"""
    try:
        with open(os.path.join(ROOT, 'editor', 'server.js'), encoding='utf-8') as f:
            src = f.read()
        m = re.search(r"APP_VERSION\s*=\s*'([^']+)'", src)
        return m.group(1) if m else ''
    except Exception:
        return ''


def app_file_version():
    """从 editor/server.js 取 APP_FILE_VERSION —— 给 Windows 用的**四段纯数字**版本号。

    为什么要单独一个：APP_VERSION 可能带 -fork.1 这类后缀（本 fork 用它区分于上游），
    而 Windows 的 PE 文件版本号必须是 a.b.c.d 四段数字，
    rcedit 拿到 "2.1.12-fork.1" 会失败或写出错乱的版本信息。
    取不到就退回 APP_VERSION（上游的单一路径仍然能用）。"""
    try:
        with open(os.path.join(ROOT, 'editor', 'server.js'), encoding='utf-8') as f:
            src = f.read()
        m = re.search(r"APP_FILE_VERSION\s*=\s*'([^']+)'", src)
        if m and re.fullmatch(r'\d+(\.\d+){1,3}', m.group(1)):
            return m.group(1)
    except Exception:
        pass
    return app_version()


def _download_atomic(url, dest, timeout=60):
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    tmp = dest + '.tmp'
    req = urllib.request.Request(url, headers={'User-Agent': 'SubFabric/1.0'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp, open(tmp, 'wb') as out:
            shutil.copyfileobj(resp, out, 256 * 1024)
        os.replace(tmp, dest)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def ensure_icon():
    """确保 logo.ico 存在且不比 logo.png 旧。生成失败不致命(可能没装 Pillow) ——
    此时若已有入库的 logo.ico 就照用, 真的没有才报错退出。"""
    if os.path.exists(ICON_ICO) and os.path.exists(ICON_PNG):
        if os.path.getmtime(ICON_ICO) >= os.path.getmtime(ICON_PNG):
            print('图标已是最新:', ICON_ICO)
            return ICON_ICO
    if os.path.exists(ICON_PNG):
        try:
            run([sys.executable, ICON_GEN, ICON_PNG, ICON_ICO])
            return ICON_ICO
        except SystemExit as e:
            print('警告: 生成图标失败(%s), 改用已有 logo.ico' % e)
    if not os.path.exists(ICON_ICO):
        sys.exit('缺少应用图标: %s —— 放一张 logo.png 到 build/installer/ 后重跑' % ICON_ICO)
    return ICON_ICO


def ensure_rcedit():
    """rcedit 用来给 exe 写 RT_ICON/RT_GROUP_ICON 与版本信息(缓存复用)。"""
    if os.path.exists(RCEDIT):
        return RCEDIT
    os.makedirs(TOOLS, exist_ok=True)
    print('下载 rcedit:', RCEDIT_URL)
    _download_atomic(RCEDIT_URL, RCEDIT, timeout=120)
    return RCEDIT


def embed_icon_and_version(exe_path, ico):
    """给 exe 嵌入图标 + 版本信息。**必须在 postject 注入 blob 之前跑** ——
    SEA blob 在 Windows 上是以 PE 资源(RT_NODE_SEA_BLOB)形式注入的,
    rcedit 会重建整个 .rsrc 段, 后跑会把 blob 一起抹掉。"""
    rcedit = ensure_rcedit()
    ver = app_file_version() or '0.0.0'
    display = app_version() or ver
    cmd = [rcedit, exe_path,
           '--set-icon', ico,
           '--set-file-version', ver,
           '--set-product-version', ver,
           '--set-version-string', 'ProductName', 'SubFabric',
           '--set-version-string', 'FileDescription', 'SubFabric 字幕工作台',
           '--set-version-string', 'CompanyName', 'EndiVee233',
           '--set-version-string', 'LegalCopyright', 'EndiVee233']
    # 刚写出的 90MB exe 会被杀毒/索引服务短暂持有句柄，rcedit 此时报
    # "Fatal error: Unable to commit changes"（同一命令稍后再跑就成功）。
    # 构建应当可重复，这里做短重试；真失败（非占用）仍会退出。
    import time
    for attempt in range(6):
        print('>', ' '.join(cmd))
        r = subprocess.run(cmd)
        if r.returncode == 0:
            break
        if attempt == 5:
            sys.exit(f'命令失败: {cmd}')
        print('  rcedit 暂时无法写入（可能被杀毒/索引占用），%.1fs 后重试 %d/5…' % (0.4 * (attempt + 1), attempt + 1))
        time.sleep(0.4 * (attempt + 1))
    print('已嵌入图标与版本信息: v%s（文件版本 %s）' % (display, ver))


def run(cmd, **kw):
    print('>', ' '.join(cmd))
    r = subprocess.run(cmd, **kw)
    if r.returncode != 0:
        sys.exit(f'命令失败: {cmd}')


def patch_gui_subsystem(exe_path):
    """把 PE 子系统从控制台(3)改成 GUI(2): 双击 exe 不再弹出 cmd 窗口。
    Node 官方 SEA 不支持 GUI 子系统, 但只改 PE 头字段即可生效
    (Node 运行时不依赖控制台; sea-launcher.cjs 已把 console 全部静默化)。"""
    import struct
    with open(exe_path, 'rb') as f:
        data = bytearray(f.read())
    if len(data) < 64 or bytes(data[:2]) != b'MZ':
        print('警告: 不是有效的 MZ 可执行文件, 跳过 GUI 子系统修改')
        return
    e_lfanew = struct.unpack_from('<I', data, 0x3C)[0]
    opt = e_lfanew + 24
    if opt + 70 > len(data) or bytes(data[e_lfanew:e_lfanew + 4]) != b'PE\x00\x00':
        print('警告: PE 签名异常, 跳过 GUI 子系统修改')
        return
    magic = struct.unpack_from('<H', data, opt)[0]
    if magic not in (0x10B, 0x20B):
        print('警告: 未知 Optional Header magic, 跳过 GUI 子系统修改')
        return
    sub_off = opt + 68          # PE32/PE32+ 的 Subsystem 字段都在 OptionalHeader+68
    if struct.unpack_from('<H', data, sub_off)[0] == 2:
        print('已是 GUI 子系统, 无需修改')
        return
    struct.pack_into('<H', data, sub_off, 2)   # IMAGE_SUBSYSTEM_WINDOWS_GUI
    with open(exe_path, 'wb') as f:
        f.write(data)
    print('已切换为 GUI 子系统(双击不再弹出 cmd 窗口):', exe_path)


def strip_invalid_signature(exe_path):
    """清掉 PE 里残留但已失效的 Authenticode 证书表。

    rcedit 重写资源、postject 注入 SEA blob 之后，node.exe 自带的 OpenJS 签名已经失效，
    但 PE 头里的证书表目录仍指向文件尾那段签名数据。杀软对"有签名目录、哈希却对不上"的
    文件权重很高（更像伪造/被篡改的签名），而"完全未签名"只是普通状态。
    所以把目录项清零，让产物变成干净的无签名程序。"""
    import struct
    with open(exe_path, 'rb') as f:
        data = bytearray(f.read())
    if len(data) < 64 or bytes(data[:2]) != b'MZ':
        print('警告: 不是有效的 MZ 可执行文件, 跳过证书表清理')
        return
    e_lfanew = struct.unpack_from('<I', data, 0x3C)[0]
    opt = e_lfanew + 24
    if opt + 152 > len(data) or bytes(data[e_lfanew:e_lfanew + 4]) != b'PE\x00\x00':
        print('警告: PE 签名异常, 跳过证书表清理')
        return
    magic = struct.unpack_from('<H', data, opt)[0]
    if magic not in (0x10B, 0x20B):
        print('警告: 未知 Optional Header magic, 跳过证书表清理')
        return
    dd = opt + (112 if magic == 0x20B else 96)
    sec_entry = dd + 4 * 8          # data directory[4] = IMAGE_DIRECTORY_ENTRY_SECURITY
    if sec_entry + 8 > len(data):
        print('警告: PE 证书表目录越界, 跳过证书表清理')
        return
    cert_off, cert_size = struct.unpack_from('<II', data, sec_entry)   # noqa: F841 — off 仅用于日志排查
    if not cert_size:
        print('证书表为空, 无需清理:', exe_path)
        return
    struct.pack_into('<II', data, sec_entry, 0, 0)
    struct.pack_into('<I', data, opt + 64, 0)      # CheckSum 清零 = 未计算, 避免旧值失配
    # ⚠ 不能按 cert_off 截断：rcedit 重建 .rsrc 后新资源会追加在旧签名之后，
    #   证书表落在 .rsrc 节区间内部（实测 .rsrc 末尾还有 33KB 资源数据），
    #   截断会把 .rsrc 后半段一起砍掉，文件直接变成"Exec format error"。
    #   只清目录项即可：没有目录指向，尾部那段字节就只是普通节数据。
    print('已清除失效签名目录项: %s（证书表 %d 字节保留在 .rsrc 内，不再被引用）'
          % (os.path.basename(exe_path), cert_size))
    with open(exe_path, 'wb') as f:
        f.write(data)


def validate_sea_exe(exe_path):
    """Reject a console executable or an incomplete SEA injection before deployment."""
    import struct
    with open(exe_path, 'rb') as f:
        data = f.read()
    if len(data) < 64 or data[:2] != b'MZ':
        raise RuntimeError('SEA 输出不是有效的 Windows 程序')
    pe = struct.unpack_from('<I', data, 0x3C)[0]
    opt = pe + 24
    if opt + 112 > len(data) or data[pe:pe + 4] != b'PE\x00\x00':
        raise RuntimeError('SEA 输出的 PE 头无效')
    magic = struct.unpack_from('<H', data, opt)[0]
    if magic not in (0x10B, 0x20B) or struct.unpack_from('<H', data, opt + 68)[0] != 2:
        raise RuntimeError('SEA 输出仍是控制台程序，拒绝发布会弹 CMD 的版本')
    if b'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2:1' not in data:
        raise RuntimeError('SEA 启动资源未成功注入')
    security = opt + (112 if magic == 0x20B else 96) + 4 * 8
    if security + 8 > len(data) or any(struct.unpack_from('<II', data, security)):
        raise RuntimeError('SEA 输出残留失效的签名目录')


def main():
    global NODE_EXE
    if not NODE_EXE:
        NODE_EXE = find_node_exe()
    os.makedirs(BUILD, exist_ok=True)

    # 1. 生成 SEA 配置(节点 22 要求 assets 键值; 入口必须是 cjs)
    cfg = {'main': LAUNCHER, 'output': os.path.join(BUILD, 'sea-prep.blob'),
           'disableExperimentalSEAWarning': True, 'useSnapshot': False, 'useCodeCache': True}
    cfg_path = os.path.join(BUILD, 'sea-config.json')
    with open(cfg_path, 'w', encoding='utf-8') as f:
        json.dump(cfg, f, indent=2)

    # 2. 生成 blob
    run([NODE_EXE, '--experimental-sea-config', cfg_path], cwd=ROOT)

    # 3. 取一份干净的 node.exe 二进制(缓存复用)
    if not os.path.exists(CACHE):
        src = NODE_EXE
        if os.path.exists(src):
            print('复制本机 node.exe 作为底版:', src)
            with open(src, 'rb') as a, open(CACHE, 'wb') as b:
                shutil.copyfileobj(a, b, 256 * 1024)
        else:
            print('下载 node.exe:', NODE_URL)
            _download_atomic(NODE_URL, CACHE, timeout=300)

    # 4. 复制底版 → 输出名, 先写图标/版本信息, 再注入 blob
    #    顺序不能反: blob 是作为 PE 资源注入的, rcedit 重建 .rsrc 会把它抹掉
    with open(CACHE, 'rb') as a, open(OUT, 'wb') as b:
        b.write(a.read())
    ico = ensure_icon()
    embed_icon_and_version(OUT, ico)

    # 5. 注入 SEA blob(postject 是官方工具, 会保留已有的资源段)
    run([NODE_EXE, os.path.join(ROOT, 'editor', 'scripts', 'inject_postject.mjs'), OUT,
         os.path.join(BUILD, 'sea-prep.blob')], cwd=ROOT)
    patch_gui_subsystem(OUT)

    # 6. 清掉 node.exe 残留但已失效的 Authenticode 证书表（见函数注释：
    #    "有签名目录但哈希不匹配"比"未签名"更容易被杀软判成篡改/木马）
    strip_invalid_signature(OUT)
    validate_sea_exe(OUT)
    print('完成:', OUT)


if __name__ == '__main__':
    main()
