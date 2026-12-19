import { SearchEngine, type SearchWork } from './search-engine.ts'

const engine = new SearchEngine((result) => self.postMessage(result), 20)
self.onmessage = (event: MessageEvent<SearchWork>) => {
  void engine.receive(event.data).catch(() => self.postMessage({ failed: true }))
}
