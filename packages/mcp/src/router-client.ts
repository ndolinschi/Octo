export class RouterClient {
  constructor(
    readonly baseUrl: string,
    readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private url(path: string): string {
    return `${this.baseUrl.replace(/\/$/, "")}${path}`;
  }

  async postJson<T>(path: string, body: unknown): Promise<T> {
    const res = await this.fetchImpl(this.url(path), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new RouterHttpError(res.status, text);
    }
    return (await res.json()) as T;
  }

  async getJson<T>(path: string): Promise<T> {
    const res = await this.fetchImpl(this.url(path));
    if (!res.ok) {
      const text = await res.text();
      throw new RouterHttpError(res.status, text);
    }
    return (await res.json()) as T;
  }
}

export class RouterHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Octo router HTTP ${status}: ${body.slice(0, 240)}`);
    this.name = "RouterHttpError";
  }

  get isNotFound(): boolean {
    return this.status === 404;
  }
}
