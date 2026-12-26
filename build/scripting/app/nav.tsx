// The system (Liquid Glass) tab bar and search field. This stands in for the native app's apple-nav plugin
// (build/tauri/plugins/apple-nav): the page's own src/nativeTabBar.js says which tabs there are, when they show and
// what the search field holds, and gets back the taps and the typing.

import { WebView, ZStack, VStack, HStack, TabView, Tab, Spacer, Image, TextField, Button, Rectangle, Device, Navigation, useState, useEffect, useRef } from "scripting"

type Item = { key: string, title: string, symbol: string }
type Search = { visible: boolean, placeholder: string, text: string, x?: number, y?: number, width?: number }
type State = { items: Item[], selected: number, hidden: boolean, dark: boolean, ground: string, safeTop: number, search: Search }

// What the native plugin reports: the bar with the home area below it, and the height of its search bar
const BAR = 83
const BAND = 64
// where the 44 pt capsule sits in the native UISearchBar (measured on the iOS app): from its top, and in from each side
const DROP = 10
const INSET = 8

let state: State = { items: [], selected: 0, hidden: true, dark: false, ground: "#000000", safeTop: 59, search: { visible: false, placeholder: "Search", text: "" } }
let changed: () => void = () => {}
let sentTop = 0

const set = (next: Partial<State>) => { state = { ...state, ...next }; changed() }

// The plugin's commands, as bridge.ts passes them on. Events go back to the page's channel with the reply.
export function handleNav(cmd: string, args: any): { value?: any, events?: any[] } {
  if (args.safeTop !== undefined) set({ safeTop: args.safeTop })
  if (args.ground) set({ ground: args.ground })
  switch (cmd) {
    case "configure": {
      if (Number(Device.systemVersion.split(".")[0]) < (args.minMajor || 26)) return { value: { supported: false } }
      sentTop = 0
      set({ items: args.items, selected: args.selected })
      return { value: { supported: true, vertical: false }, events: [{ type: "height", value: BAR }] }
    }
    case "select": set({ selected: args.index }); return {}
    case "visibility": set({ hidden: !!args.hidden }); return {}
    case "appearance": set({ dark: !!args.dark }); return {}
    case "search": {
      const { visible, placeholder, text, x, y, width } = args
      // the person's typing is ahead of what the page last heard
      const typing = Date.now() - typedAt < 600
      set({ search: { visible, placeholder, text: typing ? state.search.text : text, x, y, width } })
      // the page pads for a field in the top band; in a Tools pane it places the field itself
      const top = visible && y === undefined ? state.safeTop + 8 + BAND + 8 : 0
      if (top === sentTop) return {}
      sentTop = top
      return { events: [{ type: "top", value: top }] }
    }
    default: return {}
  }
}

let typedAt = 0

// The web view is inside the selected tab, so the page shows through the glass. There is one web view and it can be in
// one place only: on a change it is first taken out of the old tab, then put into the new one. Doing both at once left
// a blank screen, the old tab removing the view after the new one had taken it. What shows in the gap is the page's own
// ground colour.
const MOVE_MS = 30

export function Player({ web }: { web: WebViewController }) {
  const dismiss = Navigation.useDismiss()
  const [, redraw] = useState(0)
  const count = useRef(0)
  const [holder, setHolder] = useState(-1)   // the tab that has the web view; -1 while it moves
  useEffect(() => { changed = () => redraw(++count.current); redraw(++count.current) }, [])

  const { items, selected, hidden, search } = state

  // the web view is white, or the system's colour, until it has painted again after a move
  useEffect(() => {
    web.setSettings({ isOpaque: false, backgroundColor: state.ground, underPageBackgroundColor: state.ground })
      .catch(e => console.log("nav: web view background: " + String(e)))
  }, [state.ground])
  const ready = items.length > 0
  const tab = Math.max(0, selected)

  useEffect(() => {
    if (!ready) return
    setHolder(-1)
    const timer = setTimeout(() => setHolder(tab), MOVE_MS)
    return () => clearTimeout(timer)
  }, [tab, ready])

  const send = (message: Record<string, string>) =>
    web.callAsyncJavaScript("window.__mtNav && window.__mtNav(message)", { message })

  function type(text: string) {
    typedAt = Date.now()
    set({ search: { ...state.search, text } })
    send({ type: "search", text })
  }

  function choose(index: number) {
    if (!ready) return
    // the extra last item leaves the script; the native app has none
    if (index >= items.length) {
      dismiss()
      return
    }
    set({ selected: index })
    send({ type: "selected", key: items[index].key, index: String(index) })
  }

  const searchField = search.visible && !hidden
    ? <VStack alignment="leading" spacing={0}
        padding={{ top: (search.y ?? state.safeTop + 8) + DROP, leading: (search.x ?? 16) + INSET, trailing: search.x === undefined ? 16 + INSET : 0 }}>
        {/* modifiers apply in this order: the glass must come after the size it is to fill */}
        <HStack spacing={8} padding={{ horizontal: 14 }}
          frame={search.width === undefined ? { height: 44, maxWidth: "infinity" } : { height: 44, width: search.width - 2 * INSET }}
          glassEffect>
          <Image systemName="magnifyingglass" foregroundStyle="secondaryLabel" />
          <TextField title={search.placeholder} prompt={search.placeholder} value={search.text} onChanged={type}
            autocorrectionDisabled textInputAutocapitalization="never" submitLabel="search"
            onSubmit={() => send({ type: "submit" })} />
          {search.text
            ? <Button action={() => type("")} buttonStyle="plain">
                <Image systemName="xmark.circle.fill" foregroundStyle="secondaryLabel" />
              </Button>
            : null}
        </HStack>
        <Spacer />
      </VStack>
    : null

  // before the page has said which tabs there are
  if (!ready) return <ZStack ignoresSafeArea><WebView controller={web} /></ZStack>

  const tabs = [...items, { key: "close", title: "Close", symbol: "xmark" }]

  return <TabView tabIndex={tab} onTabIndexChanged={choose} preferredColorScheme={state.dark ? "dark" : "light"}>
    {tabs.map((item, index) =>
      <Tab key={item.key} title={item.title} systemImage={item.symbol} value={index}>
        <ZStack alignment="topLeading" ignoresSafeArea
          toolbarVisibility={{ visibility: hidden ? "hidden" : "visible", bars: ["tabBar"] }}>
          {/* a Rectangle that ignores the safe area: a background on the tab's content stops short of its edges */}
          <Rectangle fill={state.ground as any} ignoresSafeArea />
          {index === holder ? <WebView controller={web} /> : null}
          {searchField}
        </ZStack>
      </Tab>)}
  </TabView>
}
