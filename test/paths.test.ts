import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDownloadUrl,
  displayStoragePath,
  encodeStoragePath,
  joinStoragePath,
  normalizeStoragePath,
  stripStorageBasePath,
} from "../src/paths.js";

test("normalizeStoragePath handles slashes and dots", () => {
  assert.equal(normalizeStoragePath(""), "/");
  assert.equal(normalizeStoragePath("/"), "/");
  assert.equal(normalizeStoragePath("SongPackages/Sympathy"), "/SongPackages/Sympathy");
  assert.equal(normalizeStoragePath("//SongPackages//Sympathy/"), "/SongPackages/Sympathy");
  assert.equal(normalizeStoragePath("SongPackages\\Sympathy"), "/SongPackages/Sympathy");
  assert.throws(() => normalizeStoragePath("/SongPackages/../secret"), /invalid storage path/);
});

test("joinStoragePath combines mount path and module path", () => {
  assert.equal(joinStoragePath("/", "SongPackages/Sympathy"), "/SongPackages/Sympathy");
  assert.equal(
    joinStoragePath("/local", "SongPackages/Sympathy"),
    "/local/SongPackages/Sympathy",
  );
});

test("stripStorageBasePath returns path relative to the mount", () => {
  assert.equal(
    stripStorageBasePath("/", "/SongPackages/Sympathy/a.zip"),
    "/SongPackages/Sympathy/a.zip",
  );
  assert.equal(
    stripStorageBasePath("/local", "/local/SongPackages/Sympathy/a.zip"),
    "/SongPackages/Sympathy/a.zip",
  );
  assert.throws(
    () => stripStorageBasePath("/local", "/other/SongPackages/a.zip"),
    /outside storage base/,
  );
});

test("displayStoragePath removes the leading slash", () => {
  assert.equal(displayStoragePath("/SongPackages/Sympathy/a.zip"), "SongPackages/Sympathy/a.zip");
});

test("buildDownloadUrl encodes path segments", () => {
  assert.equal(
    buildDownloadUrl("https://pan.example.com/", "/SongPackages/Sympathy/a b#1.zip"),
    "https://pan.example.com/d/SongPackages/Sympathy/a%20b%231.zip",
  );
  assert.equal(
    buildDownloadUrl("https://pan.example.com", "/SongPackages/Sympathy/中文.zip"),
    "https://pan.example.com/d/SongPackages/Sympathy/%E4%B8%AD%E6%96%87.zip",
  );
  assert.equal(
    buildDownloadUrl("https://pan.example.com/alist", "/SongPackages/a.zip"),
    "https://pan.example.com/alist/d/SongPackages/a.zip",
  );
  assert.equal(
    encodeStoragePath("/SongPackages/中文/a.zip"),
    "SongPackages/%E4%B8%AD%E6%96%87/a.zip",
  );
});
