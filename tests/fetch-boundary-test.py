"""下载入口与 wheel 解包边界，纯标准库、临时目录、无网络。"""
import builtins
from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'asr'))
from fetch import fetch_cli, selector, ytdlp


class FetchBoundaryTest(unittest.TestCase):
    def test_urls(self):
        allowed = ['https://www.youtube.com/watch?v=x', 'youtu.be/x',
                   'https://m.youtube.com./x', 'HTTPS://YOUTUBE.COM/x',
                   'https://youtube-nocookie.com/embed/x']
        for url in allowed:
            with self.subTest(url=url):
                self.assertEqual(selector.site_of(url), 'youtube')
        rejected = ['https://youtube.com.evil.invalid/x', 'https://evil.invalid/?youtube.com',
                    'https://youtube.com@evil.invalid/x', 'ftp://youtube.com/x',
                    'https://notyoutube.com/x', 'https://[invalid', '', None]
        for url in rejected:
            with self.subTest(url=url):
                self.assertEqual(selector.site_of(url), '')

    def test_rejected_cli_never_bootstraps_or_creates_output(self):
        with tempfile.TemporaryDirectory() as directory:
            destination = Path(directory) / 'not-created'
            with patch.object(ytdlp, 'ensure') as ensure, redirect_stdout(io.StringIO()) as output:
                result = fetch_cli.main(['--url', 'https://invalid.local/?youtube.com', '--out', str(destination)])
            self.assertEqual(result, 2)
            self.assertIn('"type": "error"', output.getvalue())
            ensure.assert_not_called()
            self.assertFalse(destination.exists())

    def test_draft_audio_has_no_video_fallback(self):
        for url in ('https://youtu.be/fixture', 'https://www.bilibili.com/video/BVfixture'):
            with self.subTest(url=url), tempfile.TemporaryDirectory() as root, \
                    patch.object(ytdlp, 'ensure', return_value=(True, '')), \
                    patch.object(ytdlp, 'require'), patch.object(fetch_cli, 'find_js_runtimes', return_value=[]), \
                    patch.object(fetch_cli, 'extract_with_cookie_retry', return_value=({}, '')) as extract, \
                    redirect_stdout(io.StringIO()):
                fetch_cli.main(['--url', url, '--out', root, '--audio-only', '--custom-format', 'best'])
                _, opts, _, download = extract.call_args.args
                self.assertTrue(download)
                self.assertEqual(opts['format'], 'bestaudio')

    def test_playback_probe_only_emits_selected_tracks_and_media_headers(self):
        info = {'title': 'fixture', 'requested_formats': [
            {'url': 'https://media.googlevideo.com/video', 'ext': 'mp4', 'vcodec': 'avc1',
             'http_headers': {'User-Agent': 'fixture', 'Cookie': 'private', 'Authorization': 'private'}},
            {'url': 'https://media.googlevideo.com/audio', 'ext': 'm4a', 'vcodec': 'none'},
        ]}
        with tempfile.TemporaryDirectory() as root, redirect_stdout(io.StringIO()) as out, \
                patch.object(ytdlp, 'ensure', return_value=(True, '')), patch.object(ytdlp, 'require'), \
                patch.object(fetch_cli, 'find_js_runtimes', return_value=[]), \
                patch.object(fetch_cli, 'extract_with_cookie_retry', return_value=(info, '')) as extract:
            self.assertEqual(fetch_cli.main(['--url', 'https://youtu.be/fixture', '--out', root, '--playback']), 0)
            self.assertFalse(extract.call_args.args[-1])
            self.assertEqual(list(Path(root).iterdir()), [])
        done = json.loads(out.getvalue().splitlines()[-1])
        self.assertEqual([track['kind'] for track in done['tracks']], ['video', 'audio'])
        self.assertEqual(done['tracks'][0]['headers'], {'User-Agent': 'fixture'})

    def test_wheel_paths(self):
        bad = ['/yt_dlp/escape.txt', '\\yt_dlp\\escape.txt', '//yt_dlp/escape.txt',
               'C:/yt_dlp/escape.txt', 'yt_dlp/C:/escape.txt', 'yt_dlp/file:stream',
               'yt_dlp/../../escape.txt', 'yt_dlp\\..\\..\\escape.txt', 'yt_dlp/./escape.txt']
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for index, member in enumerate(bad):
                with self.subTest(member=member):
                    destination = root / str(index)
                    archive = root / (str(index) + '.whl')
                    with zipfile.ZipFile(archive, 'w') as wheel:
                        wheel.writestr('yt_dlp/__init__.py', '# valid package')
                        # 保留原始反斜杠，不让 Windows 的 ZipInfo 构造器先归一化它。
                        info = zipfile.ZipInfo('placeholder')
                        info.filename = member
                        wheel.writestr(info, 'must never be written')
                    mkdir, open_file = Path.mkdir, builtins.open

                    def checked_mkdir(path, *args, _destination=destination, _mkdir=mkdir, **kwargs):
                        self.assertTrue(path.resolve().is_relative_to(_destination.resolve()))
                        return _mkdir(path, *args, **kwargs)

                    def checked_open(path, *args, _destination=destination, _open=open_file, **kwargs):
                        self.assertTrue(Path(path).resolve().is_relative_to(_destination.resolve()))
                        self.assertNotIn(':', Path(path).name)
                        return _open(path, *args, **kwargs)

                    with patch.object(ytdlp, '_PKG_DIR', destination), \
                            patch.object(Path, 'mkdir', checked_mkdir), \
                            patch.object(builtins, 'open', checked_open):
                        self.assertTrue(ytdlp._unpack_wheel(archive))
                    self.assertEqual((destination / 'yt_dlp/__init__.py').read_text(), '# valid package')
                    self.assertEqual([p.relative_to(destination).as_posix() for p in destination.rglob('*') if p.is_file()],
                                     ['yt_dlp/__init__.py'])

    def test_normal_wheel_layout(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            archive = root / 'valid.whl'
            with zipfile.ZipFile(archive, 'w') as wheel:
                for name in ['yt_dlp/__init__.py', 'yt_dlp/utils/__init__.py', 'yt_dlp-1.dist-info/METADATA']:
                    wheel.writestr(name, name)
                wheel.writestr('yt_dlp-1.dist-info/RECORD', 'ignored')
                wheel.writestr('unrelated/data.txt', 'ignored')
            with patch.object(ytdlp, '_PKG_DIR', root / 'installed'):
                self.assertTrue(ytdlp._unpack_wheel(archive))
            self.assertEqual(len([p for p in (root / 'installed').rglob('*') if p.is_file()]), 3)


if __name__ == '__main__':
    unittest.main()
