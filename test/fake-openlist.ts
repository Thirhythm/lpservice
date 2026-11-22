import type {
  OpenListCloudApi,
  OpenListDirectoryEntry,
  OpenListDirectoryListing,
  OpenListFileInfo,
  OpenListFileObject,
  OpenListSearchResult,
  OpenListTaskInfo,
} from "../src/openlist.js";

export class FakeOpenList implements OpenListCloudApi {
  lastPath = "";

  constructor(
    public files: OpenListFileObject[] = [],
    public siteUrl = "https://pan.example.com",
  ) {}

  async listFiles(openlistPath: string): Promise<OpenListFileObject[]> {
    this.lastPath = openlistPath;
    return this.files;
  }

  async getSiteUrl(): Promise<string> {
    return this.siteUrl;
  }

  async listDirectory(openlistPath: string): Promise<OpenListDirectoryListing> {
    this.lastPath = openlistPath;
    return { content: this.files, total: this.files.length, write: false };
  }

  async getInfo(): Promise<OpenListFileInfo> {
    throw new Error("FakeOpenList.getInfo is not implemented");
  }

  async getDirectories(): Promise<OpenListDirectoryEntry[]> {
    return [];
  }

  async search(): Promise<OpenListSearchResult> {
    return { content: [], total: 0 };
  }

  async makeDirectory(): Promise<void> {
    throw new Error("FakeOpenList.makeDirectory is not implemented");
  }

  async rename(): Promise<void> {
    throw new Error("FakeOpenList.rename is not implemented");
  }

  async move(): Promise<void> {
    throw new Error("FakeOpenList.move is not implemented");
  }

  async copy(): Promise<void> {
    throw new Error("FakeOpenList.copy is not implemented");
  }

  async remove(): Promise<void> {
    throw new Error("FakeOpenList.remove is not implemented");
  }

  async upload(): Promise<void> {
    throw new Error("FakeOpenList.upload is not implemented");
  }

  async waitForTask(): Promise<OpenListTaskInfo> {
    throw new Error("FakeOpenList.waitForTask is not implemented");
  }
}
