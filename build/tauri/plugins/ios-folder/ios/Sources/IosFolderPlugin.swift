import Foundation
import SwiftRs
import Tauri
import UIKit
import UniformTypeIdentifiers

// The folder grant for the folder library on iPhone and iPad: the person picks any folder in the Files app (On My iPhone, iCloud Drive, a
// cloud provider's or sync tool's folder), and the library lives there.
//
// What this file does, and nothing else:
//  - pick:    the system folder picker. The chosen folder's security-scoped access is started (so the page can look in it) and the path is
//             returned. Nothing is saved yet: the person still has to confirm, and the folder they had stays saved until then.
//  - keep:    saves the picked folder (its bookmark) as the library folder.
//  - restore: makes the access match what is saved: at launch it resolves the saved bookmark, refreshes it when stale and starts access; after
//             a pick the person did not confirm, it puts access back on the saved folder. Says whether that worked.
//  - save / select / drop: the folders the person can switch between each keep a copy of their bookmarks, under an id the
//             page gives: save copies the saved folder's, select makes a copy the saved folder (restore then opens it), drop
//             removes a copy.
//  - stop / forget: end access (the app is leaving the folder), or also drop the bookmark (back to the default folder).
//  - choose:  the system's file picker: the chosen files are copied into a folder of the app's cache that the page names. It is how the page
//             opens files; it has nothing to do with the folder grant either.
//  - fetch:   makes a file or folder available on the device (a coordinated read, which makes a cloud provider download it) before a scan or read.
//  - export:  the system's "save to" screen: copies files the page wrote in the app's cache to where the person chooses. It is how
//             backups and exports are saved; it has nothing to do with the folder grant.
//  - replace / move / remove: the three writes that change a file already in the folder, done through NSFileCoordinator so the provider
//    (iCloud, a File Provider extension) sees one change instead of a file that vanishes and another that appears.
// While access is started the folder has an ordinary path, so the fs plugin and the Rust listing read and write it as they do any folder.
//
// Two bookmarks are kept, made with different option sets (iOS has no security-scope option: a bookmark from the picker is implicitly
// scoped, and Apple's engineers say iOS uses plain ones). restore tries the plain one, then the minimal one, and reports which worked in
// `via`, so a test on a device shows which survives a relaunch.

struct PathArgs: Decodable {
    let path: String
}

struct IdArgs: Decodable {
    let id: String
}

struct ExportArgs: Decodable {
    let paths: [String]
}

struct ChooseArgs: Decodable {
    let dir: String // where the chosen files' copies go
    let multiple: Bool
    let extensions: [String] // empty: any file
}

struct ReplaceArgs: Decodable {
    let path: String // the file to replace
    let from: String // the finished file next to it that takes its place
}

struct MoveArgs: Decodable {
    let from: String
    let to: String // must not exist: the caller checks (a move never replaces)
}

public class IosFolderPlugin: Plugin, UIDocumentPickerDelegate {
    private static let plainKey = "net.zathu.majestictab.libraryFolder.bookmark"
    private static let minimalKey = "net.zathu.majestictab.libraryFolder.bookmark.minimal"
    private static let nameKey = "net.zathu.majestictab.libraryFolder.name"

    private var accessed: URL?
    private var pending: Invoke?
    private var exporting = false // the open picker is export's, not pick's
    private var chooseDir: URL? // set while the open picker is choose's
    private let work = DispatchQueue(label: "net.zathu.majestictab.ios-folder", qos: .userInitiated, attributes: .concurrent)

    // MARK: pick

    @objc public func pick(_ invoke: Invoke) throws {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if self.pending != nil {
                invoke.reject("A folder picker is already open.")
                return
            }
            guard let top = self.topViewController() else {
                invoke.reject("No window to show the folder picker in.")
                return
            }
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [UTType.folder], asCopy: false)
            picker.delegate = self
            picker.allowsMultipleSelection = false
            self.pending = invoke
            self.exporting = false
            self.chooseDir = nil
            top.present(picker, animated: true)
        }
    }

    public func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        let invoke = pending
        pending = nil
        chooseDir = nil
        invoke?.resolve(["state": "cancelled"])
    }

    public func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        let invoke = pending
        pending = nil
        if let dir = chooseDir {
            chooseDir = nil
            deliver(urls, into: dir, to: invoke)
            return
        }
        guard let url = urls.first else {
            invoke?.resolve(["state": "cancelled"])
            return
        }
        if exporting {
            invoke?.resolve(["state": "ok"]) // the system has copied the file there
            return
        }
        // The picked URL carries the grant: access must start before the bookmark is made and before anything reads the folder
        let started = url.startAccessingSecurityScopedResource()
        guard started else {
            invoke?.reject("The system did not give access to that folder.")
            return
        }
        let previous = accessed
        accessed = url
        if let previous = previous, previous != url { previous.stopAccessingSecurityScopedResource() }
        invoke?.resolve(["state": "ok", "path": url.path, "name": url.lastPathComponent])
    }

    // MARK: export

    @objc public func export(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(ExportArgs.self)
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if self.pending != nil {
                invoke.reject("Another file screen is already open.")
                return
            }
            guard let top = self.topViewController() else {
                invoke.reject("No window to show the save screen in.")
                return
            }
            let picker = UIDocumentPickerViewController(forExporting: args.paths.map { URL(fileURLWithPath: $0) }, asCopy: true)
            picker.delegate = self
            self.pending = invoke
            self.exporting = true
            self.chooseDir = nil
            top.present(picker, animated: true)
        }
    }

    // MARK: share

    // The share sheet, presented here and not by the web view's navigator.share, which iOS drew on some iPhones as a narrow panel cut off
    // in the bottom corner. An iPhone takes the system's own sheet; only an iPad, which needs a popover, is given an anchor.
    @objc public func share(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(ExportArgs.self)
        DispatchQueue.main.async { [weak self] in
            guard let top = self?.topViewController() else {
                invoke.reject("No window to show the share sheet in.")
                return
            }
            if top is UIActivityViewController {
                invoke.resolve(["state": "cancelled"]) // already open
                return
            }
            let sheet = UIActivityViewController(activityItems: args.paths.map { URL(fileURLWithPath: $0) }, applicationActivities: nil)
            if UIDevice.current.userInterfaceIdiom == .pad, let popover = sheet.popoverPresentationController {
                popover.sourceView = top.view
                popover.sourceRect = CGRect(x: top.view.bounds.midX, y: top.view.bounds.midY, width: 0, height: 0)
                popover.permittedArrowDirections = []
            }
            sheet.completionWithItemsHandler = { _, completed, _, _ in
                sheet.completionWithItemsHandler = nil // answer once, and let the sheet go
                invoke.resolve(["state": completed ? "ok" : "cancelled"])
            }
            top.present(sheet, animated: true)
        }
    }

    // MARK: choose

    @objc public func choose(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(ChooseArgs.self)
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if self.pending != nil {
                invoke.reject("Another file screen is already open.")
                return
            }
            guard let top = self.topViewController() else {
                invoke.reject("No window to show the file picker in.")
                return
            }
            let types = args.extensions.compactMap { UTType(filenameExtension: $0) }
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: types.isEmpty ? [UTType.item] : types, asCopy: true)
            picker.delegate = self
            picker.allowsMultipleSelection = args.multiple
            self.pending = invoke
            self.exporting = false
            self.chooseDir = URL(fileURLWithPath: args.dir, isDirectory: true)
            top.present(picker, animated: true)
        }
    }

    // Each copy gets its own folder, so two files with one name both keep it
    private func deliver(_ urls: [URL], into dir: URL, to invoke: Invoke?) {
        work.async {
            do {
                var files: [[String: String]] = []
                for url in urls {
                    let folder = dir.appendingPathComponent(UUID().uuidString, isDirectory: true)
                    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                    let target = folder.appendingPathComponent(url.lastPathComponent)
                    try FileManager.default.moveItem(at: url, to: target)
                    files.append(["path": target.path, "name": url.lastPathComponent])
                }
                invoke?.resolve(["files": files])
            } catch {
                invoke?.reject(error.localizedDescription)
            }
        }
    }

    // MARK: keep

    @objc public func keep(_ invoke: Invoke) throws {
        guard let url = accessed else {
            invoke.reject("No folder is picked.")
            return
        }
        let saved = saveBookmarks(for: url)
        UserDefaults.standard.set(url.lastPathComponent, forKey: IosFolderPlugin.nameKey)
        invoke.resolve(["bookmarked": saved])
    }

    private func saveBookmarks(for url: URL) -> Bool {
        var any = false
        if let data = try? url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil) {
            UserDefaults.standard.set(data, forKey: IosFolderPlugin.plainKey)
            any = true
        } else {
            UserDefaults.standard.removeObject(forKey: IosFolderPlugin.plainKey)
        }
        if let data = try? url.bookmarkData(options: .minimalBookmark, includingResourceValuesForKeys: nil, relativeTo: nil) {
            UserDefaults.standard.set(data, forKey: IosFolderPlugin.minimalKey)
            any = true
        } else {
            UserDefaults.standard.removeObject(forKey: IosFolderPlugin.minimalKey)
        }
        return any
    }

    // MARK: the folders to switch between

    private var bookmarkKeys: [String] { [IosFolderPlugin.plainKey, IosFolderPlugin.minimalKey, IosFolderPlugin.nameKey] }

    private func copyBookmarks(from: String, to: String) {
        let defaults = UserDefaults.standard
        for key in bookmarkKeys {
            if let value = defaults.object(forKey: key + from) { defaults.set(value, forKey: key + to) } else { defaults.removeObject(forKey: key + to) }
        }
    }

    @objc public func save(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(IdArgs.self)
        copyBookmarks(from: "", to: "." + args.id)
        invoke.resolve()
    }

    @objc public func select(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(IdArgs.self)
        let defaults = UserDefaults.standard
        if defaults.data(forKey: IosFolderPlugin.plainKey + "." + args.id) == nil && defaults.data(forKey: IosFolderPlugin.minimalKey + "." + args.id) == nil {
            invoke.reject("Access to that folder was not kept. Choose it again.")
            return
        }
        copyBookmarks(from: "." + args.id, to: "")
        invoke.resolve()
    }

    @objc public func drop(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(IdArgs.self)
        for key in bookmarkKeys { UserDefaults.standard.removeObject(forKey: key + "." + args.id) }
        invoke.resolve()
    }

    // MARK: restore

    // state: "none" (nothing was chosen), "ok" (access is back; path is set), "lost" (a folder was chosen but access could not be restored:
    // the person left the folder, deleted it, signed out of the provider, or the bookmark did not survive)
    @objc public func restore(_ invoke: Invoke) throws {
        let defaults = UserDefaults.standard
        let plain = defaults.data(forKey: IosFolderPlugin.plainKey)
        let minimal = defaults.data(forKey: IosFolderPlugin.minimalKey)
        if plain == nil && minimal == nil {
            accessed?.stopAccessingSecurityScopedResource()
            accessed = nil
            invoke.resolve(["state": "none"])
            return
        }
        var lastError = "The saved folder could not be found."
        for (label, data) in [("plain", plain), ("minimal", minimal)] {
            guard let data = data else { continue }
            var stale = false
            do {
                let url = try URL(resolvingBookmarkData: data, options: [], relativeTo: nil, bookmarkDataIsStale: &stale)
                guard url.startAccessingSecurityScopedResource() else {
                    lastError = "The system did not give access to the saved folder."
                    continue
                }
                var isDir: ObjCBool = false
                guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), isDir.boolValue else {
                    url.stopAccessingSecurityScopedResource()
                    lastError = "The saved folder is no longer there."
                    continue
                }
                if let previous = accessed, previous != url { previous.stopAccessingSecurityScopedResource() }
                accessed = url
                if stale { _ = saveBookmarks(for: url) }
                defaults.set(url.lastPathComponent, forKey: IosFolderPlugin.nameKey)
                invoke.resolve(["state": "ok", "path": url.path, "name": url.lastPathComponent, "via": label, "stale": stale])
                return
            } catch {
                lastError = error.localizedDescription
            }
        }
        invoke.resolve(["state": "lost", "reason": lastError, "name": defaults.string(forKey: IosFolderPlugin.nameKey) ?? ""])
    }

    // MARK: stop and forget

    @objc public func stop(_ invoke: Invoke) throws {
        accessed?.stopAccessingSecurityScopedResource()
        accessed = nil
        invoke.resolve()
    }

    @objc public func forget(_ invoke: Invoke) throws {
        accessed?.stopAccessingSecurityScopedResource()
        accessed = nil
        let defaults = UserDefaults.standard
        defaults.removeObject(forKey: IosFolderPlugin.plainKey)
        defaults.removeObject(forKey: IosFolderPlugin.minimalKey)
        defaults.removeObject(forKey: IosFolderPlugin.nameKey)
        invoke.resolve()
    }

    // MARK: coordinated work

    // Brings a file (or the listing of a folder) onto the device. An iCloud Drive item that is not downloaded is asked for first
    // (startDownloadingUbiquitousItem), then a coordinated read waits until the provider has it: a File Provider extension materializes the
    // item for a coordinated read. Resolves with the size the file has now, or 0 for a folder.
    @objc public func fetch(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(PathArgs.self)
        work.async {
            let url = URL(fileURLWithPath: args.path)
            if let values = try? url.resourceValues(forKeys: [.isUbiquitousItemKey, .ubiquitousItemDownloadingStatusKey]),
               values.isUbiquitousItem == true, values.ubiquitousItemDownloadingStatus != .current {
                try? FileManager.default.startDownloadingUbiquitousItem(at: url)
            }
            var coordError: NSError?
            var innerError: Error?
            var size: Int64 = 0
            NSFileCoordinator(filePresenter: nil).coordinate(readingItemAt: url, options: [], error: &coordError) { readURL in
                do {
                    let attrs = try FileManager.default.attributesOfItem(atPath: readURL.path)
                    size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
                    if (attrs[.type] as? FileAttributeType) == .typeDirectory { size = 0 }
                } catch { innerError = error }
            }
            if let e = coordError ?? (innerError as NSError?) { invoke.reject(e.localizedDescription); return }
            invoke.resolve(["size": size])
        }
    }

    // Puts a finished file over an existing one (or creates it) in one coordinated write: the provider sees the target change once.
    @objc public func replace(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(ReplaceArgs.self)
        work.async {
            let target = URL(fileURLWithPath: args.path)
            let source = URL(fileURLWithPath: args.from)
            var coordError: NSError?
            var innerError: Error?
            NSFileCoordinator(filePresenter: nil).coordinate(writingItemAt: target, options: .forReplacing, error: &coordError) { writeURL in
                do {
                    if FileManager.default.fileExists(atPath: writeURL.path) {
                        _ = try FileManager.default.replaceItemAt(writeURL, withItemAt: source)
                    } else {
                        try FileManager.default.moveItem(at: source, to: writeURL)
                    }
                } catch { innerError = error }
            }
            if let e = coordError ?? (innerError as NSError?) { invoke.reject(e.localizedDescription); return }
            invoke.resolve()
        }
    }

    @objc public func move(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(MoveArgs.self)
        work.async {
            let from = URL(fileURLWithPath: args.from)
            let to = URL(fileURLWithPath: args.to)
            var coordError: NSError?
            var innerError: Error?
            NSFileCoordinator(filePresenter: nil).coordinate(writingItemAt: from, options: .forMoving, writingItemAt: to, options: .forReplacing, error: &coordError) { fromURL, toURL in
                do { try FileManager.default.moveItem(at: fromURL, to: toURL) } catch { innerError = error }
            }
            if let e = coordError ?? (innerError as NSError?) { invoke.reject(e.localizedDescription); return }
            invoke.resolve()
        }
    }

    @objc public func remove(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(PathArgs.self)
        work.async {
            let url = URL(fileURLWithPath: args.path)
            var coordError: NSError?
            var innerError: Error?
            NSFileCoordinator(filePresenter: nil).coordinate(writingItemAt: url, options: .forDeleting, error: &coordError) { deleteURL in
                do { try FileManager.default.removeItem(at: deleteURL) } catch { innerError = error }
            }
            if let e = coordError ?? (innerError as NSError?) { invoke.reject(e.localizedDescription); return }
            invoke.resolve()
        }
    }

    // MARK: window

    private func topViewController() -> UIViewController? {
        var window: UIWindow?
        for scene in UIApplication.shared.connectedScenes {
            guard let windowScene = scene as? UIWindowScene else { continue }
            if let key = windowScene.windows.first(where: { $0.isKeyWindow }) { window = key; break }
            if window == nil { window = windowScene.windows.first }
        }
        var top = window?.rootViewController
        while let presented = top?.presentedViewController { top = presented }
        return top
    }
}

@_cdecl("init_plugin_ios_folder")
public func initPlugin() -> Plugin {
    return IosFolderPlugin()
}
