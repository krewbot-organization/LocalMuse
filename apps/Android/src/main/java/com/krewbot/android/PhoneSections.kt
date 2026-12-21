package com.krewbot.android

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.*
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.json.JSONObject

@Composable
fun GroupTitle(label: String) {
    Text(label,Modifier.padding(start=16.dp,top=16.dp),style=MaterialTheme.typography.titleMedium,color=scheme.onSurfaceVariant)
}

@Composable
fun FormGroup(content: @Composable ColumnScope.()->Unit) {
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(24.dp)).background(scheme.surface).padding(16.dp,10.dp),
        verticalArrangement=Arrangement.spacedBy(8.dp),content=content)
}

@Composable
fun HelpText(label: String) {
    Text(label,Modifier.padding(horizontal=16.dp),color=scheme.onSurfaceVariant,style=MaterialTheme.typography.bodySmall)
}

@Composable
fun SectionIntro(title: String, detail: String) {
    Column(Modifier.padding(16.dp,8.dp),verticalArrangement=Arrangement.spacedBy(4.dp)) {
        Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(12.dp)) {
            Glyph(title,scheme.onSurfaceVariant,23)
            Text(title,style=MaterialTheme.typography.titleLarge,color=scheme.onSurfaceVariant)
        }
        Text(detail,color=scheme.onSurfaceVariant)
    }
}

@Composable
fun SettingLine(label:String, value:String, enabled:Boolean=true, icon:String?=null, action:(()->Unit)?=null) {
    val tap=if(action!=null) Modifier.clickable(enabled=enabled,onClick=action) else Modifier
    Row(Modifier.fillMaxWidth().then(tap).heightIn(min=42.dp),
        verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(8.dp)) {
        if(icon!=null) Box(Modifier.background(scheme.surfaceVariant,RoundedCornerShape(8.dp)).padding(6.dp)) {
            Glyph(icon,when(icon) {
                "Calendar" -> scheme.error
                "To-do" -> Color(0xff448ae4)
                else -> scheme.onSurfaceVariant
            },22)
        }
        Text(label,Modifier.weight(1f))
        Text(value,color=if(action==null) scheme.onSurfaceVariant else scheme.primary)
        if(action!=null) Glyph("Forward",scheme.onSurfaceVariant,14)
    }
}

@Composable
fun CheckInGroup(settings:JSONObject, editable:Boolean, save:(String,Any)->Unit) {
    GroupTitle("Background check-in")
    val enabled=settings.optBoolean("enabled")
    val start=settings.getInt("startHour")
    val end=settings.getInt("endHour")
    FormGroup {
        Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically) {
            Text("Check in on my mail and calendar",Modifier.weight(1f))
            Switch(enabled,{save("enabled",it)},enabled=editable)
        }
        if(enabled) for((key,label) in listOf("startHour" to "From","endHour" to "Until","everyHours" to "Every")) {
            val choices=when(key) { "startHour" -> 0 until end; "endHour" -> start+1..24; else -> 1..12 }
            fun format(hour:Int)=if(key=="everyHours") "$hour hour"+if(hour==1) "" else "s"
                else java.time.LocalTime.of(hour%24,0).format(java.time.format.DateTimeFormatter.ofLocalizedTime(java.time.format.FormatStyle.SHORT))
            var open by remember { mutableStateOf(false) }
            HorizontalDivider(color=scheme.outlineVariant)
            Box {
                SettingLine(label,format(settings.getInt(key)),editable) { open=true }
                DropdownMenu(open,{open=false}) {
                    for (h in choices) DropdownMenuItem({Text(format(h))},{open=false;save(key,h)})
                }
            }
        }
    }
    HelpText("Looks at new mail and calendar changes, updates To-do and posts to the Feed. It messages you only when something is urgent.")
}

@Composable
fun RemoteGroup(connection:Connection?, method:String, revision:Int, display:@Composable (JSONObject)->Unit) {
    var value by remember(connection,method) { mutableStateOf<JSONObject?>(null) }
    var failure by remember(connection,method) { mutableStateOf("") }
    var retry by remember { mutableIntStateOf(0) }
    DisposableEffect(connection,method,revision,retry) {
        var current=true
        failure=""
        connection?.call(method,obj(),failure={ if(current) { value=null;failure=it } }) { if(current) value=it }
        onDispose { current=false }
    }
    when {
        failure.isNotBlank() -> TextButton(onClick={retry++}) { Text("Try again · $failure") }
        value==null -> LinearProgressIndicator()
        else -> display(value!!)
    }
}

private fun tokens(n:Long):String {
    if(n<1000) return n.toString()
    val scale=if(n<1000000) 1000.0 else 1000000.0
    return java.text.DecimalFormat(if(n/scale<10) "0.#" else "0").format(n/scale)+if(scale==1000.0) "k" else "M"
}

@Composable
fun UsageGroups(data:JSONObject) {
    for ((key,label) in listOf("today" to "Today","month" to "This month")) {
        GroupTitle(label)
        FormGroup {
            val models=data.rows(key)
            if(models.isEmpty()) Text("No usage yet",color=scheme.onSurfaceVariant)
            for ((index,item) in models.withIndex()) {
                if(index>0) HorizontalDivider(color=scheme.outlineVariant)
                Row {
                    Text(item.optString("name",item.optString("model")),Modifier.weight(1f))
                    Text(tokens(item.optLong("input")+item.optLong("output")))
                }
                val parts=listOf("input" to "in","output" to "out","cacheRead" to "cached","cacheWrite" to "cache writes")
                Text(parts.joinToString(" · ") { (k,title)->tokens(item.optLong(k))+" "+title },
                    style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
            }
        }
    }
    GroupTitle("Chats")
    FormGroup {
        if(data.rows("chats").isEmpty()) Text("No chats yet",color=scheme.onSurfaceVariant)
        for(item in data.rows("chats")) {
            val count=item.optLong("tokens")
            val max=item.optLong("compactAt",data.optLong("compactAt")).coerceAtLeast(1)
            Row {
                Text(item.optString("title"),Modifier.weight(1f))
                Text(tokens(count)+" of "+tokens(max),color=scheme.onSurfaceVariant)
            }
            Box(Modifier.fillMaxWidth().height(5.dp).background(scheme.surfaceVariant,capsule)) {
                Box(Modifier.fillMaxWidth((count.toFloat()/max).coerceIn(0f,1f)).fillMaxHeight().background(scheme.primary,capsule))
            }
        }
    }
    HelpText("How much of each chat the model reads on every reply.")
}

@Composable
fun BlankPanel(icon:String,title:String,description:String) {
    val browser=icon=="Browser"
    Column(Modifier.fillMaxWidth().padding(top=if(icon=="Link") 86.dp else 128.dp),
        horizontalAlignment=Alignment.CenterHorizontally,verticalArrangement=Arrangement.spacedBy(10.dp)) {
        if(browser) Glyph(icon,scheme.onSurfaceVariant,56)
        else Box(Modifier.size(172.dp).background(Brush.radialGradient(listOf(scheme.tertiary.copy(alpha=.48f),Color.Transparent))),
            contentAlignment=Alignment.Center) {
            Box(Modifier.size(90.dp).raised(RoundedCornerShape(30.dp)),contentAlignment=Alignment.Center) {
                Glyph(icon,scheme.tertiary,42)
            }
            Box(Modifier.offset(47.dp,(-42).dp)) { Glyph("Sparkle",Color(0xfff5b562),16) }
            Box(Modifier.offset((-52).dp,36.dp)) { Glyph("Sparkle",scheme.tertiary,12) }
        }
        Text(title,style=MaterialTheme.typography.titleLarge,textAlign=TextAlign.Center)
        Text(description,Modifier.padding(horizontal=20.dp),textAlign=TextAlign.Center,color=scheme.onSurfaceVariant)
    }
}

@Composable
fun MediaTile(connection: Connection?, item: JSONObject, save: () -> Unit, delete: () -> Unit) {
    val id = item.getString("id")
    val name = item.getString("name")
    var image by remember(connection,id) { mutableStateOf<android.graphics.Bitmap?>(null) }
    var actions by remember(connection,id) { mutableStateOf(false) }
    LaunchedEffect(connection,id) {
        if (!item.optString("mime").startsWith("video/")) connection?.thumbnail(id) { image = it }
    }
    Box(Modifier.fillMaxSize().clip(RoundedCornerShape(16.dp)).background(scheme.surface)
        .clickable { actions=true }, contentAlignment=Alignment.Center) {
        val bitmap = image
        if (bitmap == null) Glyph("Library", scheme.primary,32)
        else Image(bitmap.asImageBitmap(),null,Modifier.fillMaxSize().semantics { testTag="media-ready" },contentScale=ContentScale.Crop)
        Text(name,Modifier.align(Alignment.BottomStart).fillMaxWidth()
            .background(Brush.verticalGradient(listOf(Color.Transparent,Color.Black.copy(alpha=.72f))))
            .padding(start=10.dp,top=28.dp,bottom=10.dp,end=10.dp),color=Color.White,maxLines=1,fontSize=13.sp)
        DropdownMenu(actions,{ actions=false }) {
            DropdownMenuItem(text={Text("Save file")},onClick={actions=false;save()})
            DropdownMenuItem(text={Text("Delete file",color=scheme.error)},onClick={actions=false;delete()})
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AssistantSheet(title: String, adding: Boolean, onClose: () -> Unit, content: @Composable ColumnScope.() -> Unit) {
    ModalBottomSheet(onDismissRequest=onClose, containerColor=scheme.background) {
        Column(Modifier.fillMaxWidth().heightIn(min=320.dp).verticalScroll(rememberScrollState()).padding(horizontal=20.dp),
            verticalArrangement=Arrangement.spacedBy(12.dp)) {
            Box(Modifier.fillMaxWidth(),contentAlignment=Alignment.Center) {
                Text(title,Modifier.fillMaxWidth(.50f),textAlign=TextAlign.Center,style=MaterialTheme.typography.titleMedium)
                TextButton(onClick=onClose,modifier=Modifier.fillMaxWidth(.25f).align(if(adding) Alignment.CenterStart else Alignment.CenterEnd),
                    contentPadding=PaddingValues(horizontal=2.dp)) {
                    Text(if(adding) "Cancel" else "Done")
                }
            }
            content()
        }
    }
}

@Composable
fun AddAssistantSheet(onClose: () -> Unit, onConnect: () -> Unit) {
    AssistantSheet("Add an assistant",true,onClose) {
        Text("Another assistant, with its own chats, memory and devices.",Modifier.fillMaxWidth().padding(vertical=6.dp),
            textAlign=TextAlign.Center,color=scheme.onSurfaceVariant)
        FormGroup {
            DrawerRow("Connect your own","Link",detail="A Mac or server you run yourself: scan its code or paste its link.",detailLines=Int.MAX_VALUE,action=onConnect)
        }
    }
}

@Composable
fun AssistantPickerSheet(assistants: Map<String,String>, active: String?, name: String, palette: String,
                         onClose: () -> Unit, onAdd: () -> Unit, onSelect: (String) -> Unit) {
    AssistantSheet("Assistants",false,onClose) {
        FormGroup {
            assistants.entries.forEachIndexed { index, (id,title) ->
                if(index>0) HorizontalDivider(Modifier.padding(start=52.dp),color=scheme.outlineVariant)
                Row(Modifier.fillMaxWidth().clickable { onSelect(id) }.semantics { selected=id==active }.padding(vertical=6.dp),
                    verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(12.dp)) {
                    MuseFace(if(id==active) palette else "",40)
                    Text(if(id==active) name else title,Modifier.weight(1f),style=MaterialTheme.typography.titleMedium)
                    if(id==active) Glyph("Done",scheme.primary)
                }
            }
        }
        HelpText("Each assistant has its own chats, memory and tools.")
        FormGroup { DrawerRow("Add an assistant","Attach",action=onAdd) }
    }
}

@Composable
fun SetupCard(content: @Composable ColumnScope.() -> Unit) {
    val shape=RoundedCornerShape(16.dp)
    Column(Modifier.fillMaxWidth().border(1.dp,scheme.outlineVariant,shape).clip(shape).background(scheme.surface),content=content)
}

@Composable
private fun ProviderLogo(provider:String, size:Int) {
    val shape=RoundedCornerShape((size/4).dp)
    Box(Modifier.size(size.dp).clip(shape).background(Color.White).border(1.dp,scheme.outlineVariant,shape),
        contentAlignment=Alignment.Center) {
        val logo=when(provider) {
            "claude-subscription","anthropic" -> R.drawable.logo_claude
            "chatgpt-subscription","openai" -> R.drawable.logo_openai
            else -> null
        }
        if(logo!=null) Image(androidx.compose.ui.res.painterResource(logo),null,Modifier.size((size*.72f).dp))
        else Glyph("Sparkle",Color(0xff4875d9),size*3/4)
    }
}

@Composable
fun SetupChoice(title:String, description:String, note:String?=null, logos:Boolean=false, action:()->Unit) {
    Row(Modifier.fillMaxWidth().clickable(onClick=action).padding(14.dp),
        horizontalArrangement=Arrangement.spacedBy(14.dp),verticalAlignment=Alignment.CenterVertically) {
        Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(3.dp)) {
            Text(title,style=MaterialTheme.typography.titleMedium)
            Text(description,color=scheme.onSurfaceVariant,style=MaterialTheme.typography.bodyMedium)
            if(note!=null) Text(note,Modifier.padding(top=2.dp),color=scheme.onSurfaceVariant,style=MaterialTheme.typography.bodySmall)
        }
        if(logos) Row(horizontalArrangement=Arrangement.spacedBy((-6).dp)) {
            for(id in listOf("claude-subscription","chatgpt-subscription","google")) ProviderLogo(id,22)
        }
        Glyph("Forward",scheme.onSurfaceVariant,13,true)
    }
}

// A provider added through More providers stays selected when the server accepts the key.
internal class SetupProviders(provider: String, status: String) {
    private val defaults=listOf("claude-subscription","chatgpt-subscription","google")
    val connected=provider.takeIf { it.isNotBlank() && status in listOf("ok","unknown") }
    val rows=if(connected!=null && connected !in defaults) defaults+connected else defaults
    val initial=connected ?: defaults.first()
}

@Composable
fun SetupProvider(id:String, picked:Boolean, connected:Boolean, select:()->Unit) {
    val name=when(id) {
        "claude-subscription" -> "Claude"
        "chatgpt-subscription" -> "ChatGPT"
        "google" -> "Gemini"
        "anthropic" -> "Anthropic"
        "openai" -> "OpenAI"
        "openrouter" -> "OpenRouter"
        "opencode-free" -> "Free models"
        else -> id
    }
    val detail=when(id) {
        "claude-subscription" -> "Claude Pro or Max plan"
        "chatgpt-subscription" -> "ChatGPT Plus or Pro plan"
        "google" -> "API key · free tier from Google AI Studio"
        else -> "API key"
    }
    Row(Modifier.fillMaxWidth().background(if(picked) scheme.primaryContainer else scheme.surface)
        .clickable(role=Role.RadioButton,onClick=select).semantics { selected=picked }.padding(14.dp,12.dp),
        horizontalArrangement=Arrangement.spacedBy(12.dp),verticalAlignment=Alignment.CenterVertically) {
        RadioButton(selected=picked,onClick=null)
        ProviderLogo(id,28)
        Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(2.dp)) {
            Text(name,style=MaterialTheme.typography.titleMedium)
            Text(if(connected) "Connected" else detail,
                color=scheme.onSurfaceVariant,style=MaterialTheme.typography.bodyMedium)
        }
    }
}
