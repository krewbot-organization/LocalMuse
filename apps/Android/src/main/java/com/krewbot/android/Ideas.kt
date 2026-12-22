package com.krewbot.android

import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.*
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.text.font.FontWeight
import kotlinx.coroutines.delay
import org.json.JSONArray
import org.json.JSONObject

private val reasons = linkedMapOf("not_relevant" to "Not relevant", "repetitive" to "Too repetitive",
    "too_specific" to "Too specific", "dislike" to "I don't like it", "hide" to "I just want to hide it")

@Composable
private fun IdeaCheck(checked: Boolean, tint: Color = scheme.primary, size: Int = 20) {
    Box(Modifier.size(size.dp).then(if(checked) Modifier.background(tint,capsule)
        else Modifier.border(1.dp,scheme.onSurfaceVariant,capsule)), contentAlignment=Alignment.Center) {
        if(checked) Glyph("Done",scheme.onPrimary,size-7,true)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun IdeaList(modifier: Modifier, ideas: List<JSONObject>, name: String, loading: Boolean, busy: Boolean,
             act: (String, JSONObject, (JSONObject) -> Unit) -> Unit, open: (String) -> Unit) {
    var preview by remember { mutableStateOf<JSONObject?>(null) }
    var feedback by remember { mutableStateOf<String?>(null) }
    var toast by remember { mutableStateOf<Pair<String,String?>?>(null) }
    val sections=ideas.groupBy { if(it.optString("kind")=="personal") "" else it.optString("section").ifBlank { "More ideas" } }
    fun start(id: String, skipped: Set<Int>) {
        act("ideas.start",obj("id" to id,"skipParts" to JSONArray(skipped.sorted()))) {
            preview=null
            open(it.getString("chatId"))
        }
    }
    @Composable fun actions(id: String, expanded: Boolean, excluded: Set<Int>, close: () -> Unit) {
        DropdownMenu(expanded=expanded,onDismissRequest=close) {
            DropdownMenuItem({ Text("Let's do it") },{ close(); start(id,excluded) },enabled=!busy)
            DropdownMenuItem({ Text("More like this") },{
                close()
                act("ideas.feedback",obj("id" to id,"feedback" to "more")) {
                    preview=null
                    toast="Thanks for the feedback." to null
                }
            },enabled=!busy)
            DropdownMenuItem({ Text("Not interested",color=scheme.error) },{
                close()
                act("ideas.dismiss",obj("id" to id)) {
                    preview=null
                    toast="Idea dismissed" to id
                }
            },enabled=!busy)
        }
    }
    Box(modifier.fillMaxWidth()) {
        LazyColumn(verticalArrangement=Arrangement.spacedBy(22.dp),contentPadding=PaddingValues(vertical=16.dp)) {
            if(!loading && ideas.isEmpty()) item { BlankPanel("Ideas","No ideas yet.","New ideas appear here as $name learns about you.") }
            for((title,group) in sections) item(key=title) {
                Column(verticalArrangement=Arrangement.spacedBy(10.dp)) {
                    if(title.isNotEmpty()) Text(title,Modifier.semantics { heading() },style=MaterialTheme.typography.titleMedium)
                    SetupCard {
                        group.forEachIndexed { index,idea ->
                            val id=idea.getString("id")
                            key(id) {
                                var menu by remember { mutableStateOf(false) }
                                if(index>0) HorizontalDivider(Modifier.padding(start=70.dp),color=scheme.outlineVariant)
                                Box {
                                    Row(Modifier.fillMaxWidth().combinedClickable(onClick={preview=idea},onLongClick={menu=true})
                                        .padding(14.dp,10.dp),verticalAlignment=Alignment.CenterVertically,
                                        horizontalArrangement=Arrangement.spacedBy(12.dp)) {
                                        Box(Modifier.size(44.dp).background(scheme.primaryContainer.copy(alpha=.5f),RoundedCornerShape(12.dp)),
                                            contentAlignment=Alignment.Center) { Text(idea.getString("emoji"),fontSize=28.sp) }
                                        Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(3.dp)) {
                                            Text(idea.getString("title"),style=MaterialTheme.typography.titleMedium,fontSize=18.sp,lineHeight=23.sp)
                                            Text(idea.getString("summary"),color=scheme.onSurfaceVariant,fontSize=18.sp,lineHeight=23.sp,maxLines=5,overflow=TextOverflow.Ellipsis)
                                        }
                                        if(idea.optString("state")=="started") Box(Modifier.semantics { contentDescription="Started" }) {
                                            val sage=if(scheme.background.luminance()<.5f) Color(0xff8CC7A6) else Color(0xff4F8A6B)
                                            IdeaCheck(true,sage,18)
                                        }
                                    }
                                    actions(id,menu,emptySet()) { menu=false }
                                }
                            }
                        }
                    }
                }
            }
        }
        toast?.let { (message,id) ->
            LaunchedEffect(toast) { delay(8000);toast=null }
            Row(Modifier.align(Alignment.TopCenter).padding(top=12.dp).raised(capsule).padding(18.dp,11.dp),
                verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(14.dp)) {
                Text(message)
                if(id!=null) TextButton(onClick={toast=null;feedback=id}) { Text("Give feedback") }
            }
        }
    }
    preview?.let { idea ->
        val id=idea.getString("id")
        var skipped by remember(id) { mutableStateOf(emptySet<Int>()) }
        var menu by remember(id) { mutableStateOf(false) }
        val height=with(androidx.compose.ui.platform.LocalDensity.current) { androidx.compose.ui.platform.LocalWindowInfo.current.containerSize.height.toDp() }
        var expanded by remember(id) { mutableStateOf(false) }
        val limit=if(expanded || height<570.dp) height*.87f else height*.49f
        ModalBottomSheet(onDismissRequest={preview=null},containerColor=scheme.background,
            modifier=Modifier.padding(9.dp),shape=RoundedCornerShape(36.dp),
            scrimColor=Color.Black.copy(alpha=if(scheme.background.luminance()<.5f) .49f else .20f),dragHandle=null,
            sheetState=rememberModalBottomSheetState(skipPartiallyExpanded=true)) {
            MatchSheetDimming()
            Column(Modifier.fillMaxWidth().heightIn(max=limit)) {
                val expandGesture = if (height < 570.dp) Modifier else Modifier.semantics {
                    contentDescription=if(expanded) "Collapse idea" else "Expand idea"
                }.clickable { expanded=!expanded }.pointerInput(id) {
                    var distance=0f
                    detectVerticalDragGestures(onDragStart={distance=0f},onDragEnd={
                        if(distance < -12.dp.toPx()) expanded=true
                        if(distance > 12.dp.toPx()) expanded=false
                    }) { change,dy -> change.consume(); distance+=dy }
                }
                Box(Modifier.fillMaxWidth().height(26.dp).then(expandGesture),contentAlignment=Alignment.Center) {
                    Box(Modifier.size(54.dp,5.dp).background(scheme.onSurface.copy(alpha=.20f),capsule))
                }
                Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal=24.dp),
                    verticalArrangement=Arrangement.spacedBy(18.dp)) {
                    Row(verticalAlignment=Alignment.CenterVertically) {
                        Text(idea.getString("emoji"),fontSize=40.sp)
                        Spacer(Modifier.weight(1f))
                        IconAction("Close","Close idea",round=true) { preview=null }
                    }
                    Column(verticalArrangement=Arrangement.spacedBy(6.dp)) {
                        Text(idea.getString("title"),style=MaterialTheme.typography.titleLarge)
                        Text(idea.getString("summary"),color=scheme.onSurfaceVariant)
                    }
                    val parts=idea.rows("parts")
                    if(parts.isNotEmpty()) {
                        Text("What's included",style=MaterialTheme.typography.titleMedium)
                        SetupCard {
                            parts.forEachIndexed { i,part ->
                                if(i>0) HorizontalDivider(Modifier.padding(start=52.dp),color=scheme.outlineVariant)
                                val included=i !in skipped
                                val locked=included && parts.size-skipped.size==1
                                Row(Modifier.fillMaxWidth().toggleable(included,enabled=!busy,role=Role.Checkbox) {
                                    if(!locked) skipped=if(it) skipped-i else skipped+i
                                }.semantics { if(locked) stateDescription="At least one part stays" }.padding(12.dp,10.dp),
                                    verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(12.dp)) {
                                    val icon=when(part.getString("kind")) {
                                        "memory" -> "Identity"
                                        "schedule" -> "Schedules"
                                        "todo" -> "To-do"
                                        "space" -> "Library"
                                        "email" -> "Mail"
                                        else -> "Files"
                                    }
                                    Box(Modifier.size(28.dp).background(scheme.primaryContainer.copy(alpha=.6f),RoundedCornerShape(8.dp)),
                                        contentAlignment=Alignment.Center) { Glyph(icon,scheme.primary,14) }
                                    Column(Modifier.weight(1f).alpha(if(included) 1f else .5f)) {
                                        Text(part.getString("title"),style=MaterialTheme.typography.titleMedium)
                                        Text(part.getString("detail"),color=scheme.onSurfaceVariant,style=MaterialTheme.typography.bodySmall)
                                    }
                                    Box(Modifier.alpha(if(locked) .5f else 1f)) { IdeaCheck(included) }
                                }
                            }
                        }
                    }
                    val explanation=idea.optString("howItWorks")
                    if(explanation.isNotEmpty()) {
                        Column(verticalArrangement=Arrangement.spacedBy(6.dp)) {
                            Text("How it works",style=MaterialTheme.typography.titleMedium)
                            Text(explanation,color=scheme.onSurfaceVariant,style=MaterialTheme.typography.bodyMedium)
                        }
                    }
                    Spacer(Modifier.height(6.dp))
                }
                HorizontalDivider(color=scheme.outlineVariant)
                Row(Modifier.padding(24.dp,14.dp),horizontalArrangement=Arrangement.spacedBy(10.dp),verticalAlignment=Alignment.CenterVertically) {
                    Box {
                        Box(Modifier.size(40.dp).clip(capsule).background(scheme.primaryContainer)
                            .clickable { menu=true }.semantics { contentDescription="Idea actions" },
                            contentAlignment=Alignment.Center) { Glyph("More",scheme.primary,15,true) }
                        actions(id,menu,skipped) { menu=false }
                    }
                    Button(onClick={ start(id,skipped) },enabled=!busy,modifier=Modifier.weight(1f).heightIn(min=44.dp),
                        colors=ButtonDefaults.buttonColors(disabledContainerColor=scheme.primary.copy(alpha=.35f),
                            disabledContentColor=scheme.onPrimary)) {
                        if(busy) CircularProgressIndicator(Modifier.size(16.dp),color=scheme.onPrimary,strokeWidth=2.dp)
                        else Glyph("Wand",scheme.onPrimary,18,true)
                        Spacer(Modifier.width(8.dp))
                        Text("Let's do it",fontSize=16.sp,fontWeight=FontWeight.SemiBold)
                    }
                }
            }
        }
    }
    feedback?.let { id ->
        var reason by remember(id) { mutableStateOf<String?>(null) }
        var words by remember(id) { mutableStateOf("") }
        ModalBottomSheet(onDismissRequest={feedback=null},containerColor=scheme.background) {
            Column(Modifier.verticalScroll(rememberScrollState()).padding(24.dp),verticalArrangement=Arrangement.spacedBy(16.dp)) {
                Row(verticalAlignment=Alignment.CenterVertically) {
                    Text("What didn't work about this idea?",Modifier.weight(1f),style=MaterialTheme.typography.titleMedium)
                    IconAction("Close","Close feedback") { feedback=null }
                }
                SetupCard {
                    for((code,label) in reasons) {
                        if(code!=reasons.keys.first()) HorizontalDivider(color=scheme.outlineVariant)
                        Row(Modifier.fillMaxWidth().clickable { reason=if(reason==code) null else code }.semantics { selected=reason==code }
                            .padding(12.dp,10.dp),verticalAlignment=Alignment.CenterVertically) {
                            Text(label,Modifier.weight(1f))
                            IdeaCheck(reason==code)
                        }
                    }
                }
                OutlinedTextField(words,{words=it.take(500)},Modifier.fillMaxWidth(),maxLines=4,label={Text("Anything else? (optional)")})
                Button(enabled=!busy && (reason!=null || words.isNotBlank()),modifier=Modifier.fillMaxWidth(),onClick={
                    val params=obj("id" to id)
                    reason?.let { params.put("reason",it) }
                    if(words.isNotBlank()) params.put("text",words.trim())
                    act("ideas.dismiss",params) { feedback=null;toast="Thanks for the feedback." to null }
                }) { Text("Send") }
            }
        }
    }
}
