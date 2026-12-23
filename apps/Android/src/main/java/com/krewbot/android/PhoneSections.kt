package com.krewbot.android

import androidx.compose.ui.graphics.luminance

import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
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
    Text(label,Modifier.padding(start=20.dp,top=12.dp),style=MaterialTheme.typography.titleMedium,color=scheme.onSurfaceVariant)
}

internal val groupedSurface: Color
    @Composable get() = if (scheme.background.luminance() < .5f) Color(0xFF2C2C2E) else scheme.surface

@Composable
fun FormGroup(content: @Composable ColumnScope.()->Unit) {
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(24.dp)).background(groupedSurface).padding(18.dp,12.dp),
        verticalArrangement=Arrangement.spacedBy(8.dp),content=content)
}

@Composable
fun HelpText(label: String) {
    Text(label,Modifier.padding(horizontal=20.dp),color=scheme.onSurfaceVariant,style=MaterialTheme.typography.bodySmall,fontSize=13.sp,lineHeight=17.sp)
}

@Composable
fun SectionIntro(title: String, detail: String) {
    Column(Modifier.padding(start=20.dp,end=20.dp,top=12.dp,bottom=15.dp),verticalArrangement=Arrangement.spacedBy(5.dp)) {
        Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(12.dp)) {
            Glyph(title,scheme.onSurfaceVariant,23)
            Text(title,style=MaterialTheme.typography.titleLarge,color=scheme.onSurfaceVariant)
        }
        Text(detail,color=scheme.onSurface.copy(alpha=.48f),style=MaterialTheme.typography.bodyLarge)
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
    Column(Modifier.fillMaxWidth().padding(top=if(icon=="Link") 50.dp else 145.dp),
        horizontalAlignment=Alignment.CenterHorizontally,verticalArrangement=Arrangement.spacedBy(10.dp)) {
        if(browser) Glyph(icon,scheme.onSurfaceVariant,56)
        else Box(Modifier.size(172.dp).background(Brush.radialGradient(listOf(scheme.tertiary.copy(alpha=.48f),Color.Transparent))),
            contentAlignment=Alignment.Center) {
            Box(Modifier.size(98.dp).raised(RoundedCornerShape(30.dp)),contentAlignment=Alignment.Center) {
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
internal fun AssistantSheet(title: String, adding: Boolean, onClose: () -> Unit,
                           edit: (@Composable () -> Unit)? = null, content: @Composable ColumnScope.() -> Unit) {
    val height=with(androidx.compose.ui.platform.LocalDensity.current) { androidx.compose.ui.platform.LocalWindowInfo.current.containerSize.height.toDp() }
    ModalBottomSheet(onDismissRequest=onClose, containerColor=scheme.background,
        dragHandle=null, shape=RoundedCornerShape(38.dp),
        scrimColor=Color.Black.copy(alpha=if(scheme.background.luminance()<.5f) .49f else .20f),
        modifier=Modifier.padding(horizontal=9.dp,vertical=9.dp),
        sheetState=rememberModalBottomSheetState(skipPartiallyExpanded=true)) {
        MatchSheetDimming()
        Column(Modifier.fillMaxWidth().heightIn(min=height*.50f,max=height*.88f)
            .verticalScroll(rememberScrollState()).padding(20.dp,14.dp),
            verticalArrangement=Arrangement.spacedBy(18.dp)) {
            Box(Modifier.fillMaxWidth(),contentAlignment=Alignment.Center) {
                Text(title,Modifier.fillMaxWidth(.52f),textAlign=TextAlign.Center,style=MaterialTheme.typography.titleMedium)
                TextButton(onClick=onClose,modifier=Modifier.align(if(adding) Alignment.CenterStart else Alignment.CenterEnd)
                    .raised(capsule),contentPadding=PaddingValues(horizontal=14.dp)) {
                    Text(if(adding) "Cancel" else "Done",color=scheme.onSurface,style=MaterialTheme.typography.bodyMedium)
                }
                if(edit!=null) Box(Modifier.align(Alignment.CenterStart)) { edit() }
            }
            content()
        }
    }
}

@Composable
private fun AssistantWay(icon:String,title:String,detail:String,note:String?,enabled:Boolean=true,action:()->Unit) {
    SetupCard {
        Row(Modifier.fillMaxWidth().clickable(enabled=enabled,onClick=action).padding(14.dp),
            horizontalArrangement=Arrangement.spacedBy(14.dp),verticalAlignment=Alignment.CenterVertically) {
            Box(Modifier.size(40.dp).background(scheme.primary.copy(alpha=.12f),RoundedCornerShape(11.dp)),
                contentAlignment=Alignment.Center) { Glyph(icon,scheme.primary,19,true) }
            Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(2.dp)) {
                Text(title,fontWeight=FontWeight.SemiBold)
                Text(detail,style=MaterialTheme.typography.bodyMedium,color=scheme.onSurfaceVariant)
                if(note!=null) Text(note,style=MaterialTheme.typography.labelMedium,color=scheme.primary)
            }
            Glyph("Forward",scheme.onSurfaceVariant,14)
        }
    }
}

@Composable
fun AddAssistantSheet(store:Hosting?,onClose: () -> Unit, onHosted:(String)->Unit, onConnect: () -> Unit) {
    var plans by remember { mutableStateOf(false) }
    // The purchase has its own page.
    val buying=store?.checkout?.let { it.phase!=Checkout.Phase.Idle && !it.hidden }==true
    LaunchedEffect(buying) { if(buying) onClose() }
    if(plans && store!=null) {
        AssistantSheet("Private server",true,{plans=false}) {
            HostingScreen(store,null,store.currentPlan!=null,onHosted,closePlans={plans=false}) {}
        }
    } else AssistantSheet("Add an assistant",true,onClose) {
        Text("Another assistant, with its own chats, memory and devices.",Modifier.fillMaxWidth(),
            style=MaterialTheme.typography.bodyMedium,textAlign=TextAlign.Center,color=scheme.onSurfaceVariant)
        if(store?.currentPlan!=null) {
            TextButton(onClick={plans=true}) { Text("Manage cloud plan") }
        } else {
            val offer=store?.offers?.firstOrNull()
            AssistantWay("Shield","Get a private server","We run it for you, 24/7. No Mac needed.",
                offer?.price ?: "Unavailable in this build",enabled=offer!=null) { plans=true }
        }
        AssistantWay("Link","Connect your own","A Mac or server you run yourself: scan its code or paste its link.",null,action=onConnect)
    }
}

@Composable
fun AssistantPickerSheet(assistants: Map<String,String>, colors: Map<String,String>, save:(List<String>)->Boolean,
                         active: String?, name: String, palette: String,
                         onClose: () -> Unit, onAdd: () -> Unit, onSelect: (String) -> Unit) {
    var editing by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf(false) }
    var order by remember(assistants.keys.toList()) { mutableStateOf(assistants.keys.toList()) }
    fun move(id:String, offset:Int):Boolean {
        val from=order.indexOf(id)
        if (from < 0) return false
        val to=(from+offset).coerceIn(order.indices)
        if(to==from) return false
        val next=order.toMutableList().apply { add(to,removeAt(from)) }
        error=!save(next)
        if(!error) order=next
        return !error
    }
    AssistantSheet("Assistants",false,onClose,edit={
        if(assistants.size>1) TextButton(onClick={editing=!editing}) { Text(if(editing) "Finish" else "Edit") }
    }) {
        FormGroup {
            order.forEachIndexed { index,id ->
                key(id) {
                    if(index>0) HorizontalDivider(Modifier.padding(start=52.dp),color=scheme.outlineVariant)
                    val label=if(id==active) name else assistants.getValue(id)
                    Row(Modifier.fillMaxWidth().then(if(editing) Modifier else Modifier.clickable { onSelect(id) })
                        .semantics { selected=id==active }.padding(vertical=6.dp),
                        verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(12.dp)) {
                        MuseFace(if(id==active) palette else colors[id].orEmpty(),40)
                        Text(label,Modifier.weight(1f),style=MaterialTheme.typography.titleMedium)
                        if(id==active) Glyph("Done",scheme.primary)
                        if(editing) {
                            val latestMove by rememberUpdatedState<(Int)->Boolean> { offset -> move(id,offset) }
                            var rowHeight by remember { mutableIntStateOf(1) }
                            Box(Modifier.size(48.dp).onSizeChanged { rowHeight=it.height }
                                .testTag("move-$label").semantics {
                                    contentDescription="Reorder $label"
                                    customActions=buildList {
                                        if(index>0) add(CustomAccessibilityAction("Move up") { latestMove(-1) })
                                        if(index<order.lastIndex) add(CustomAccessibilityAction("Move down") { latestMove(1) })
                                    }
                                }.pointerInput(id) {
                                    var delta=0f
                                    detectDragGestures(onDragStart={delta=0f},onDragEnd={
                                        val amount=kotlin.math.round(delta/(rowHeight+28.dp.toPx())).toInt()
                                        latestMove(amount)
                                    }) { change,drag -> change.consume();delta+=drag.y }
                                },contentAlignment=Alignment.Center) { Glyph("Menu",scheme.onSurfaceVariant) }
                        }
                    }
                }
            }
        }
        if(error) Text("Couldn’t save the new order. Try again.",color=scheme.error)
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
internal fun ProviderLogo(provider:String, size:Int) {
    val shape=RoundedCornerShape((size/4).dp)
    Box(Modifier.size(size.dp).clip(shape).background(Color.White).border(1.dp,scheme.outlineVariant,shape),
        contentAlignment=Alignment.Center) {
        val logo=when(provider) {
            "claude-subscription","anthropic" -> R.drawable.logo_claude
            "chatgpt-subscription","openai" -> R.drawable.logo_openai
            else -> null
        }
        if(logo!=null) Image(androidx.compose.ui.res.painterResource(logo),null,Modifier.size((size*.72f).dp))
        else if(provider=="openrouter") {
            Box(Modifier.fillMaxSize().background(Color(0xff6255fc)),contentAlignment=Alignment.Center) {
                Glyph("Branch",Color.White,size*3/4,true)
            }
        } else Glyph("Sparkle",Color(0xff4875d9),size*3/4)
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
            Text(detail,
                color=scheme.onSurfaceVariant,style=MaterialTheme.typography.bodyMedium)
            if(connected) Text("Connected",color=Color(0xff4F8A6B),style=MaterialTheme.typography.bodySmall)
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun MoreProviders(allowServer:Boolean, dismiss:()->Unit, choose:(String)->Unit) {
    var search by remember { mutableStateOf("") }
    val options=linkedMapOf("anthropic" to "Anthropic API","openai" to "OpenAI","openrouter" to "OpenRouter")
    if(allowServer) options["model-server"]="Your model server"
    ModalBottomSheet(onDismissRequest=dismiss,containerColor=scheme.background,
        modifier=Modifier.padding(horizontal=10.dp,vertical=6.dp),
        shape=RoundedCornerShape(38.dp),scrimColor=Color.Black.copy(alpha=if(scheme.background.luminance()<.5f) .46f else .20f),
        sheetState=rememberModalBottomSheetState(skipPartiallyExpanded=true),
        dragHandle={ Box(Modifier.padding(top=6.dp).size(38.dp,5.dp).background(scheme.onSurface.copy(alpha=.2f),capsule)) }) {
        Column(Modifier.fillMaxWidth().fillMaxHeight(.505f).verticalScroll(rememberScrollState()).padding(horizontal=18.dp),
            verticalArrangement=Arrangement.spacedBy(9.dp)) {
            Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically) {
                Text("More options",Modifier.weight(1f),style=MaterialTheme.typography.titleMedium)
                TextButton(onClick=dismiss,modifier=Modifier.height(40.dp),contentPadding=PaddingValues(horizontal=4.dp)) { Text("Cancel",fontSize=17.sp) }
            }
            androidx.compose.foundation.text.BasicTextField(search,{ search=it },
                Modifier.fillMaxWidth().background(scheme.surface,RoundedCornerShape(12.dp))
                    .border(1.dp,scheme.outlineVariant,RoundedCornerShape(12.dp)).padding(horizontal=12.dp,vertical=9.dp)
                    .semantics { contentDescription="Search providers" },
                singleLine=true,textStyle=MaterialTheme.typography.bodyLarge.copy(color=scheme.onSurface),
                cursorBrush=SolidColor(scheme.primary),decorationBox={ field ->
                    Box { if(search.isEmpty()) Text("Search",color=scheme.onSurface.copy(alpha=.32f));field() }
                })
            for((id,label) in options.filterValues { it.contains(search.trim(),true) }) {
                Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(scheme.surface)
                    .clickable(role=Role.Button) { choose(id) }.padding(14.dp,12.dp),
                    verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(12.dp)) {
                    if(id=="model-server") Glyph("Browser",scheme.onSurfaceVariant,26) else ProviderLogo(id,28)
                    Text(label,Modifier.weight(1f),style=MaterialTheme.typography.titleMedium)
                    Glyph("Forward",scheme.onSurfaceVariant,14)
                }
            }
        }
    }
}

// Credentials live only for this sheet. Listing models checks the endpoint without saving it.
@Composable
internal fun ModelServerDialog(client: Connection, dismiss:()->Unit, save:(JSONObject,String)->Unit) {
    var address by remember { mutableStateOf("") }
    var key by remember { mutableStateOf("") }
    var fetching by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf("") }
    var models by remember { mutableStateOf(emptyList<String>()) }
    var selected by remember { mutableStateOf("") }
    fun reset() { error=""; models=emptyList();selected="" }
    fun credentials()=obj("url" to address.trim()).apply {
        if(key.isNotBlank()) put("key",key.filterNot { it.isWhitespace() })
    }
    AlertDialog(onDismissRequest=dismiss,title={Text("Your model server")},text={
        Column(Modifier.verticalScroll(rememberScrollState()),verticalArrangement=Arrangement.spacedBy(10.dp)) {
            OutlinedTextField(address,{address=it.take(500);reset()},enabled=!fetching,singleLine=true,label={Text("Server URL")})
            OutlinedTextField(key,{key=it.take(2000);reset()},enabled=!fetching,singleLine=true,label={Text("Key (optional)")},
                visualTransformation=androidx.compose.ui.text.input.PasswordVisualTransformation())
            if(error.isNotBlank()) Text(error,color=scheme.error)
            for(id in models) Row(Modifier.fillMaxWidth().clickable { selected=id }.padding(8.dp)) {
                RadioButton(selected==id,null)
                Text(id,Modifier.padding(start=8.dp))
            }
        }
    },confirmButton={
        TextButton(enabled=!fetching && address.isNotBlank(),onClick={
            if(selected.isNotEmpty()) save(credentials(),selected)
            else {
                fetching=true
                error=""
                client.call("settings.listModels",credentials().put("provider","model-server"),
                    failure={fetching=false;error=it}) { response ->
                    fetching=false
                    models=response.rows("models").map { it.optString("id") }.filter { it.isNotBlank() }.distinct()
                    selected=models.firstOrNull().orEmpty()
                    if(models.isEmpty()) error="No models found."
                }
            }
        }) { Text(if(selected.isEmpty()) "Connect" else "Save") }
    },dismissButton={TextButton(onClick=dismiss) { Text("Cancel") }})
}

// Material draws its own scrim. An extra dim layer in the window darkens the drawer twice.
@Composable
internal fun MatchSheetDimming() {
    val view=androidx.compose.ui.platform.LocalView.current
    SideEffect {
        (view.parent as? androidx.compose.ui.window.DialogWindowProvider)?.window?.setDimAmount(0f)
    }
}
