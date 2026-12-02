package net.zathu.majestictab

import android.content.Context
import android.database.Cursor
import android.database.MatrixCursor
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract.Document
import android.provider.DocumentsContract.Root
import android.provider.DocumentsProvider
import android.webkit.MimeTypeMap
import java.io.File
import java.io.FileNotFoundException

// Shows the library folder in the Files app and to other apps that ask for a document, read-only. The folder is the app's own
// private one, so nothing else can reach it without this. The page tells the provider where the folder is and whether the
// setting is on (LibraryFiles.configure, called through the AndroidLibraryFiles bridge in MainActivity); with no folder, or
// with the setting off (the component is then disabled), there is no root. Document ids are "root" and "root/<path>". Files
// whose names start with a dot, `.part` files (a write in progress) and symbolic links are not shown, as in the app's own list.
object LibraryFiles {
  private const val PREFS = "library_files"
  private const val KEY_ROOT = "root"
  const val ROOT_ID = "library"
  const val ROOT_DOC = "root"

  fun authority(context: Context) = context.packageName + ".library"

  fun savedRoot(context: Context): String? =
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_ROOT, null)

  fun saveRoot(context: Context, root: String) {
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY_ROOT, root).apply()
  }
}

class LibraryDocumentsProvider : DocumentsProvider() {
  private val rootProjection = arrayOf(
    Root.COLUMN_ROOT_ID, Root.COLUMN_FLAGS, Root.COLUMN_ICON, Root.COLUMN_TITLE,
    Root.COLUMN_DOCUMENT_ID, Root.COLUMN_AVAILABLE_BYTES
  )
  private val documentProjection = arrayOf(
    Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE,
    Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED, Document.COLUMN_FLAGS
  )

  override fun onCreate(): Boolean = true

  /** The library folder with symbolic links resolved, or null when the app has not said where it is (or it is not there). */
  private fun rootDir(): File? {
    val ctx = context ?: return null
    val saved = LibraryFiles.savedRoot(ctx) ?: return null
    val dir = File(saved).canonicalFile
    return if (dir.isDirectory) dir else null
  }

  private fun hidden(name: String) = name.startsWith(".") || name.endsWith(".part")

  /** The file for a document id. Anything outside the folder, through a link, or hidden is "not found". */
  private fun fileFor(documentId: String): File {
    val root = rootDir() ?: throw FileNotFoundException("The library is not shared")
    if (documentId == LibraryFiles.ROOT_DOC) return root
    if (!documentId.startsWith(LibraryFiles.ROOT_DOC + "/")) throw FileNotFoundException(documentId)
    val rel = documentId.substring(LibraryFiles.ROOT_DOC.length + 1)
    val parts = rel.split('/')
    if (parts.any { it.isEmpty() || it == "." || it == ".." || hidden(it) }) throw FileNotFoundException(documentId)
    val candidate = File(root, rel)
    val canonical = candidate.canonicalFile
    // a symbolic link anywhere on the way makes the canonical path differ from the plain one
    if (canonical.path != candidate.absoluteFile.normalize().path) throw FileNotFoundException(documentId)
    if (!canonical.path.startsWith(root.path + File.separator)) throw FileNotFoundException(documentId)
    if (!canonical.exists()) throw FileNotFoundException(documentId)
    return canonical
  }

  private fun idFor(file: File): String {
    val root = rootDir() ?: throw FileNotFoundException("The library is not shared")
    if (file.path == root.path) return LibraryFiles.ROOT_DOC
    return LibraryFiles.ROOT_DOC + "/" + file.path.substring(root.path.length + 1)
  }

  private fun mimeOf(file: File): String {
    if (file.isDirectory) return Document.MIME_TYPE_DIR
    val ext = file.extension.lowercase()
    if (ext == "json") return "application/json"
    return MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "application/octet-stream"
  }

  private fun addRow(cursor: MatrixCursor, file: File) {
    val isRoot = file.path == rootDir()?.path
    cursor.newRow()
      .add(Document.COLUMN_DOCUMENT_ID, idFor(file))
      .add(Document.COLUMN_DISPLAY_NAME, if (isRoot) "MajesticTab library" else file.name)
      .add(Document.COLUMN_MIME_TYPE, mimeOf(file))
      .add(Document.COLUMN_SIZE, if (file.isDirectory) null else file.length())
      .add(Document.COLUMN_LAST_MODIFIED, file.lastModified())
      .add(Document.COLUMN_FLAGS, 0)   // no create, write, delete or rename: read-only
  }

  override fun queryRoots(projection: Array<out String>?): Cursor {
    val cursor = MatrixCursor(projection ?: rootProjection)
    val dir = rootDir() ?: return cursor
    val ctx = context ?: return cursor
    cursor.newRow()
      .add(Root.COLUMN_ROOT_ID, LibraryFiles.ROOT_ID)
      .add(Root.COLUMN_FLAGS, Root.FLAG_LOCAL_ONLY or Root.FLAG_SUPPORTS_IS_CHILD)
      .add(Root.COLUMN_ICON, ctx.applicationInfo.icon)
      .add(Root.COLUMN_TITLE, "MajesticTab library")
      .add(Root.COLUMN_DOCUMENT_ID, LibraryFiles.ROOT_DOC)
      .add(Root.COLUMN_AVAILABLE_BYTES, dir.usableSpace)
    return cursor
  }

  override fun queryDocument(documentId: String, projection: Array<out String>?): Cursor {
    val cursor = MatrixCursor(projection ?: documentProjection)
    addRow(cursor, fileFor(documentId))
    return cursor
  }

  override fun queryChildDocuments(parentDocumentId: String, projection: Array<out String>?, sortOrder: String?): Cursor {
    val cursor = MatrixCursor(projection ?: documentProjection)
    val parent = fileFor(parentDocumentId)
    if (!parent.isDirectory) throw FileNotFoundException(parentDocumentId)
    parent.listFiles()?.filter { !hidden(it.name) && !java.nio.file.Files.isSymbolicLink(it.toPath()) }?.forEach { addRow(cursor, it) }
    return cursor
  }

  override fun isChildDocument(parentDocumentId: String, documentId: String): Boolean {
    return try {
      val parent = fileFor(parentDocumentId)
      val child = fileFor(documentId)
      child.path == parent.path || child.path.startsWith(parent.path + File.separator)
    } catch (_: FileNotFoundException) { false }
  }

  override fun getDocumentType(documentId: String): String = mimeOf(fileFor(documentId))

  override fun openDocument(documentId: String, mode: String, signal: CancellationSignal?): ParcelFileDescriptor {
    if (mode != "r") throw SecurityException("The library is read-only")
    val file = fileFor(documentId)
    if (!file.isFile) throw FileNotFoundException(documentId)
    return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
  }
}
