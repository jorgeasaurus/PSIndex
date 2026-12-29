"""Unit tests for PowerShell Gallery Atom XML parsing and pagination hardening in pipelines/common.py."""
import sys
import unittest
from pathlib import Path
from unittest import mock

PIPELINES = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PIPELINES))

import common  # noqa: E402


ATOM_HEAD = (
    '<?xml version="1.0" encoding="utf-8"?>'
    '<feed xmlns="http://www.w3.org/2005/Atom"'
    ' xmlns:d="http://schemas.microsoft.com/ado/2007/08/dataservices"'
    ' xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">'
)


def entry(version=None, is_latest=None):
    props = []
    if version is not None:
        props.append(f"<d:Version>{version}</d:Version>")
    if is_latest is not None:
        props.append(f'<d:IsLatestVersion m:type="Edm.Boolean">{is_latest}</d:IsLatestVersion>')
    return f"<entry><m:properties>{''.join(props)}</m:properties></entry>"


def feed(entries, next_href=None):
    nxt = f'<link rel="next" href="{next_href}" />' if next_href else ""
    return f"{ATOM_HEAD}{''.join(entries)}{nxt}</feed>"


class GalleryLatestVersionTests(unittest.TestCase):
    def test_finds_latest_version_in_single_page(self):
        body = feed([
            entry("1.0.0", "false"),
            entry("2.1.0", "true"),
            entry("2.2.0-preview1", "false"),
        ])
        with mock.patch.object(common, "_gallery_get", return_value=body) as get:
            self.assertEqual(common.gallery_latest_version("Az.Accounts"), "2.1.0")
            get.assert_called_once()

    def test_missing_tag_in_earlier_entry_does_not_misalign_versions(self):
        # Previously, zipping independent regex matches paired 1.0.0 with the next entry's "true".
        body = feed([
            entry(version="1.0.0", is_latest=None),
            entry(version="2.0.0", is_latest="true"),
        ])
        with mock.patch.object(common, "_gallery_get", return_value=body):
            self.assertEqual(common.gallery_latest_version("Az.Accounts"), "2.0.0")

        body_missing_version = feed([
            entry(version=None, is_latest="false"),
            entry(version="3.0.0", is_latest="true"),
        ])
        with mock.patch.object(common, "_gallery_get", return_value=body_missing_version):
            self.assertEqual(common.gallery_latest_version("Az.Accounts"), "3.0.0")

    def test_follows_valid_gallery_pagination_and_decodes_entities(self):
        page1 = feed(
            [entry("1.0.0", "false")],
            next_href="https://www.powershellgallery.com/api/v2/FindPackagesById()?id='Az.Accounts'&amp;$skiptoken=2",
        )
        page2 = feed([entry("1.5.0", "true")])
        with mock.patch.object(common, "_gallery_get", side_effect=[page1, page2]) as get:
            self.assertEqual(common.gallery_latest_version("Az.Accounts"), "1.5.0")
            self.assertEqual(
                [call.args[0] for call in get.call_args_list],
                [
                    "https://www.powershellgallery.com/api/v2/FindPackagesById()?id='Az.Accounts'",
                    "https://www.powershellgallery.com/api/v2/FindPackagesById()?id='Az.Accounts'&$skiptoken=2",
                ],
            )

    def test_rejects_non_gallery_pagination_links(self):
        bad_links = [
            "https://evil.example/api/v2/next",
            "https://powershellgallery.com.evil.example/api/v2/next",
            "http://www.powershellgallery.com/api/v2/next",
            "https://user:pass@www.powershellgallery.com/api/v2/next",
        ]
        for href in bad_links:
            with self.subTest(href=href):
                body = feed([entry("1.0.0", "false")], next_href=href)
                with mock.patch.object(common, "_gallery_get", return_value=body) as get:
                    self.assertIsNone(common.gallery_latest_version("Az.Accounts"))
                    get.assert_called_once()

    def test_caps_pagination_at_max_pages(self):
        def make_page(url):
            n = 1 if "skiptoken=" not in url else int(url.rsplit("=", 1)[1])
            return feed(
                [entry(f"1.0.{n}", "false")],
                next_href=f"https://www.powershellgallery.com/api/v2/FindPackagesById()?id='Az'&amp;$skiptoken={n + 1}",
            )

        with mock.patch.object(common, "_gallery_get", side_effect=make_page) as get:
            self.assertIsNone(common.gallery_latest_version("Az", max_pages=3))
            self.assertEqual(get.call_count, 3)

    def test_stops_on_pagination_cycle(self):
        loop_url = "https://www.powershellgallery.com/api/v2/FindPackagesById()?id='Az'"
        body = feed([entry("1.0.0", "false")], next_href=loop_url)
        with mock.patch.object(common, "_gallery_get", return_value=body) as get:
            self.assertIsNone(common.gallery_latest_version("Az", max_pages=5))
            get.assert_called_once()

    def test_malformed_xml_returns_none(self):
        with mock.patch.object(common, "_gallery_get", return_value="<feed><unclosed>"):
            self.assertIsNone(common.gallery_latest_version("Az.Accounts"))


if __name__ == "__main__":
    unittest.main()
