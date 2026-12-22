package com.krewbot.android

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import android.content.Intent
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.core.content.FileProvider
import org.json.JSONObject

@Composable
fun LibraryOptions(byTitle:Boolean, sort:(Boolean)->Unit, open:()->Unit) {
    var showing by remember { mutableStateOf(false) }
    Box {
        IconAction("More","Library options",true) { showing=true }
        DropdownMenu(expanded=showing,onDismissRequest={showing=false},
            modifier=Modifier.width(258.dp),shape=androidx.compose.foundation.shape.RoundedCornerShape(28.dp),
            offset=androidx.compose.ui.unit.DpOffset((-10).dp,(-53).dp),containerColor=scheme.surfaceContainerHigh) {
            for((label,value) in listOf("Last modified" to false,"Title" to true)) {
                DropdownMenuItem(text={Text(label)},modifier=Modifier.semantics { selected=byTitle==value },
                    leadingIcon={if(byTitle==value) Glyph("Done",scheme.primary,18)},
                    onClick={sort(value);showing=false})
            }
            HorizontalDivider()
            DropdownMenuItem(text={Text("System files")},leadingIcon={Glyph("Folder")},
                onClick={showing=false;open()})
        }
    }
}

// Activity-owned, memory only. Keep the original revision through reconnects.
class FileDraft(val server:String,val path:String,val original:JSONObject,val text:String)

@Composable
fun SystemFiles(client:Connection, server:String, draft:FileDraft?, update:(FileDraft?)->Unit, close:()->Unit, export:(String)->Unit) {
    val context=LocalContext.current
    val temp=remember { java.io.File(context.cacheDir,"file-exports") }
    var active by remember { mutableStateOf(true) }
    DisposableEffect(Unit) {
        // A receiving app may still be reading a recently shared file.
        val cutoff=System.currentTimeMillis()-60*60*1000
        temp.listFiles()?.filter { it.lastModified()<cutoff }?.forEach { it.deleteRecursively() }
        onDispose { active=false }
    }
    var loaded by remember { mutableStateOf(false) }
    var path by remember { mutableStateOf(draft?.path.orEmpty()) }
    var folder by remember { mutableStateOf(draft==null) }
    var byName by remember { mutableStateOf(true) }
    var reload by remember { mutableIntStateOf(0) }
    var discard by remember { mutableStateOf(false) }
    var deleting by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf("") }
    var files by remember { mutableStateOf(emptyList<JSONObject>()) }
    var file by remember { mutableStateOf<JSONObject?>(null) }
    var text by remember { mutableStateOf("") }
    fun launchFile(share:Boolean) {
        if(busy || !active) return
        val name=path.substringAfterLast('/')
        if(name.isBlank() || name=="." || name=="..") return
        val dir=java.io.File(temp,java.util.UUID.randomUUID().toString())
        if(!dir.mkdirs()) { error="Cannot create a temporary copy.";return }
        val target=java.io.File(dir,name)
        busy=true
        client.exportSystemFile(path,target) { ok ->
            busy=false
            if(!active || !ok) {
                dir.deleteRecursively()
                error="Could not download this file."
            } else runCatching {
                val uri=FileProvider.getUriForFile(context,context.packageName+".exports",target)
                val type=context.contentResolver.getType(uri) ?: "application/octet-stream"
                val intent=if(share) Intent(Intent.ACTION_SEND).setType(type).putExtra(Intent.EXTRA_STREAM,uri)
                    else Intent(Intent.ACTION_VIEW).setDataAndType(uri,type)
                intent.clipData=android.content.ClipData.newRawUri(name,uri)
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                context.startActivity(Intent.createChooser(intent,if(share) "Share" else "Open with"))
            }.onFailure { dir.deleteRecursively();error="No app could open this file." }
        }
    }
    val changed=(file==null && draft?.path==path) || (file?.optBoolean("editable")==true && file?.optString("text")!=text)
    val name=path.substringAfterLast('/')
    fun navigate(next:String, directory:Boolean) {
        update(null)
        path=next
        folder=directory
        loaded=false
        files=emptyList()
        file=null
        text=""
        error=""
    }
    fun up() {
        if(path.isEmpty()) close() else navigate(path.substringBeforeLast('/',""),true)
    }
    fun back() {
        if(!busy) { if(changed) discard=true else up() }
    }
    BackHandler { back() }
    DisposableEffect(client,path,folder,reload) {
        var current=true
        loaded=false
        error=""
        client.call(if(folder) "files.list" else "files.get",obj("path" to path),
            failure={ reason ->
                if(current) {
                    error=reason
                    if(draft!=null && draft.path==path) {
                        file=draft.original
                        text=draft.text
                    }
                }
            }) { data ->
            if(current) {
                loaded=true
                if(folder) files=data.rows("files")
                else if(draft!=null && draft.path==path) {
                    file=draft.original
                    text=draft.text
                    if(data.optString("revision")!=draft.original.optString("revision") ||
                        data.optLong("modifiedAt")!=draft.original.optLong("modifiedAt"))
                        error="This file changed while you were away. Copy your edits before reloading."
                }
                else { file=data;text=data.optString("text") }
            }
        }
        onDispose { current=false }
    }
    Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically) {
        if(folder) IconAction("Back","Back from system files",true) { back() }
        Column(Modifier.weight(1f).padding(horizontal=if(folder) 12.dp else 2.dp,vertical=if(folder) 0.dp else 10.dp)) {
            // Allow a break at a hyphen before splitting a long filename mid-word.
            Text(if (folder) name.ifBlank { "System files" } else name.replace("-", "-\u200B"),
                if (folder) Modifier.fillMaxWidth() else Modifier.widthIn(max=154.dp),
                textAlign=if (folder) TextAlign.Center else TextAlign.Start,
                style=if(folder) MaterialTheme.typography.titleMedium else MaterialTheme.typography.titleLarge,
                maxLines=2,overflow=TextOverflow.Ellipsis)
            if(!folder) Text(path,Modifier.widthIn(max=146.dp),style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant,maxLines=2,overflow=TextOverflow.Ellipsis)
        }
        if (folder) Spacer(Modifier.width(44.dp))
        if(!folder && file!=null) {
            var menu by remember(path) { mutableStateOf(false) }
            Box {
                IconAction("More","File options") { menu=true }
                DropdownMenu(expanded=menu,onDismissRequest={menu=false}) {
                    DropdownMenuItem(text={Text("Open with…")},enabled=!busy && !changed,
                        onClick={menu=false;launchFile(false)})
                    DropdownMenuItem(text={Text("Share")},enabled=!busy && !changed,
                        onClick={menu=false;launchFile(true)})
                    DropdownMenuItem(text={Text("Save a copy")},enabled=!busy && !changed,
                        onClick={menu=false;export(path)})
                    if(!path.startsWith("memory/")) DropdownMenuItem(text={Text("Delete",color=scheme.error)},
                        enabled=!busy,onClick={menu=false;deleting=true})
                }
            }
        }
        if(!folder) {
            file?.takeIf { it.optBoolean("editable") }?.let { original ->
                Button(modifier=Modifier.semantics { contentDescription="Save changes" },
                    contentPadding=PaddingValues(horizontal=14.dp,vertical=8.dp),
                    shape=androidx.compose.foundation.shape.RoundedCornerShape(18.dp),
                    colors=ButtonDefaults.buttonColors(disabledContainerColor=scheme.primary.copy(alpha=.35f),
                        disabledContentColor=scheme.onPrimary),enabled=loaded && changed && !busy && text.length<=1_000_000,onClick={
                    val params=obj("path" to path,"text" to text,"modifiedAt" to original.getLong("modifiedAt"))
                    if(!original.isNull("revision")) params.put("revision",original.getString("revision"))
                    busy=true
                    client.call("files.set",params,failure={busy=false;error=it}) { saved ->
                        update(null);busy=false;error="";file=saved;text=saved.optString("text")
                    }
                }) { Text("Save") }
            }
            TextButton(enabled=!busy,onClick={back()},contentPadding=PaddingValues(horizontal=6.dp),
                modifier=Modifier.semantics { contentDescription="Back from system files" }) { Text("Done") }
        }
    }
    if(busy || (!loaded && error.isEmpty())) LinearProgressIndicator(Modifier.fillMaxWidth())
    if(error.isNotEmpty()) {
        Text(error,color=scheme.error)
        if(!changed) TextButton(onClick={reload++}) { Text("Try again") }
    }
    if(folder) {
        Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically) {
            Text(if (byName) "Name" else "Last modified", Modifier.weight(1f),
                style=MaterialTheme.typography.titleMedium, color=scheme.onSurfaceVariant)
            IconAction("Sort", if (byName) "Sort by last modified" else "Sort by name") { byName = !byName }
        }
        val sorted=remember(files,byName) {
            val order=if(byName) compareBy<JSONObject> { it.getString("name").lowercase() }
                else compareByDescending { it.getLong("modifiedAt") }
            files.sortedWith(compareByDescending<JSONObject> { it.getBoolean("folder") }.then(order))
        }
        if(loaded && sorted.isEmpty()) Text("This folder is empty.",color=scheme.onSurfaceVariant)
        LazyColumn {
            items(sorted,key={ it.getString("path") }) { item ->
                val directory=item.getBoolean("folder")
                Row(Modifier.fillMaxWidth().clickable { navigate(item.getString("path"),directory) }.padding(vertical=14.dp),
                    verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(12.dp)) {
                    Glyph(if(directory) "Folder" else "Files",scheme.primary.copy(alpha=.86f),30)
                    Column(Modifier.weight(1f)) {
                        Text(item.getString("name"),style=MaterialTheme.typography.titleMedium,maxLines=1,overflow=TextOverflow.Ellipsis)
                        Text(if(directory) "Folder" else "${item.optLong("size")} bytes",
                            style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
                    }
                    Glyph("Forward",scheme.onSurfaceVariant,16)
                }
                HorizontalDivider(color=scheme.outlineVariant)
            }
        }
    } else file?.let { original ->
        if(original.optBoolean("editable")) {
            OutlinedTextField(text,{
                text=it
                update(if(it==original.optString("text")) null else FileDraft(server,path,original,it))
            },Modifier.fillMaxSize().semantics { contentDescription="File contents" },enabled=!busy,
                shape=androidx.compose.foundation.shape.RoundedCornerShape(12.dp),
                colors=OutlinedTextFieldDefaults.colors(unfocusedContainerColor=scheme.surface,focusedContainerColor=scheme.surface,
                    unfocusedBorderColor=scheme.outlineVariant),
                textStyle=MaterialTheme.typography.bodyMedium.copy(fontFamily=FontFamily.Monospace))
        } else if(original.has("text")) SelectionContainer {
            Text(text,Modifier.verticalScroll(rememberScrollState()))
        } else Column(Modifier.fillMaxWidth(),horizontalAlignment=Alignment.CenterHorizontally) {
            Text("Not a text file",style=MaterialTheme.typography.titleLarge)
            Text("${original.optLong("size")} bytes. Only text files open here.",color=scheme.onSurfaceVariant)
            Button(enabled=!busy,onClick={launchFile(false)}) { Text("Open with…") }
        }
    }
    if(discard || deleting) AlertDialog(onDismissRequest={discard=false;deleting=false},
        title={Text(if(deleting) "Delete $name?" else "Discard changes?")},
        text={Text(if(deleting) "This permanently deletes the file from your assistant’s folder." else "Unsaved edits will be lost.")},
        confirmButton={TextButton(onClick={
            if(deleting) {
                deleting=false
                busy=true
                client.call("files.delete",obj("path" to path),failure={busy=false;error=it}) { busy=false;up() }
            } else { discard=false;up() }
        }) { Text(if(deleting) "Delete" else "Discard",color=scheme.error) }},
        dismissButton={TextButton(onClick={discard=false;deleting=false}) { Text("Cancel") }})
}
