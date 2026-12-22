package com.krewbot.android

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.*
import androidx.compose.ui.geometry.*
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.*
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.*
import kotlinx.coroutines.delay

// MuseTheme in LocalMuseUI/Theme.swift. Keep both appearances together.
@Composable fun MuseTheme(dark: Boolean, content: @Composable () -> Unit) {
    fun tint(light: Int, night: Int) = Color((if (dark) night else light) or 0xff000000.toInt())
    val ink = tint(0x2A1F27,0xF4ECF0)
    val canvas = tint(0xFBF8F3,0x1C181E)
    val surface = tint(0xFFFFFF,0x2A242D)
    val accent = tint(0x7A3E62,0xE7A6C8)
    val wash = tint(0xF3E6EC,0x3B2C37)
    val colors = (if (dark) darkColorScheme() else lightColorScheme()).copy(
        primary=accent, onPrimary=tint(0xFFFFFF,0x2A1622), primaryContainer=wash, onPrimaryContainer=accent,
        secondary=accent, secondaryContainer=wash, onSecondaryContainer=ink, tertiary=tint(0xE9775F,0xF29A83),
        surface=surface, onSurface=ink, background=canvas, onBackground=ink, surfaceContainerLow=surface,
        surfaceContainer=surface, surfaceContainerHigh=surface, surfaceContainerHighest=tint(0xF4EEE7,0x231E25),
        surfaceVariant=tint(0xF1EEEA,0x2E2830), onSurfaceVariant=ink.copy(alpha=.58f),
        outlineVariant=tint(0xEADFE3,0x3A3239), error=tint(0xC2410C,0xFB923C))
    fun face(size:Int, height:Int, weight:FontWeight = FontWeight.Normal) =
        TextStyle(fontSize=size.sp,lineHeight=height.sp,fontWeight=weight,letterSpacing=(-.12).sp)
    MaterialTheme(colorScheme=colors, typography=Typography(
        bodyLarge=face(17,22),bodyMedium=face(16,21),bodySmall=face(12,16),
        titleLarge=face(22,28,FontWeight.Bold),titleMedium=face(17,22,FontWeight.SemiBold),
        headlineMedium=face(28,34,FontWeight.Bold),labelLarge=face(15,20,FontWeight.SemiBold),
        labelMedium=face(13,17,FontWeight.SemiBold),labelSmall=face(11,14,FontWeight.SemiBold)),content=content)
}

val scheme: ColorScheme @Composable get() = MaterialTheme.colorScheme
val capsule = RoundedCornerShape(50)
@Composable fun Modifier.raised(shape:Shape=RoundedCornerShape(16.dp),fill:Color=scheme.surface) =
    shadow(9.dp,shape,clip=false,ambientColor=scheme.primary.copy(alpha=.15f),spotColor=scheme.primary.copy(alpha=.12f))
        .background(fill,shape).border(1.dp,scheme.outlineVariant,shape)

@Composable fun MuseFace(palette:String="", sizeDp:Int=30, thinking:Boolean=false, smiling:Boolean=false) {
    val stops = when(palette) {
        "ocean" -> listOf(0x3BA7C9,0x8FD3E8,0x2E4A9E)
        "forest" -> listOf(0x5FA36B,0xC9DE7A,0x245C46)
        "sunset" -> listOf(0xF27D52,0xF9C74F,0xB5398C)
        "lilac" -> listOf(0xB08AE0,0xF1B5D8,0x6B4FA8)
        "mono" -> listOf(0x9A9AA1,0xE4E4E7,0x4A4A52)
        else -> listOf(0xE9775F,0xF5B562,0x7A3E62)
    }.map { Color(it or 0xff000000.toInt()) }
    var blink by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { while(true) { delay(4100); blink=true; delay(130); blink=false } }
    Canvas(Modifier.size(sizeDp.dp).then(if(sizeDp>=70) Modifier.shadow(16.dp,CircleShape,ambientColor=stops.first(),spotColor=stops.first()) else Modifier)) {
        val d=size.width
        rotate(30f) { drawCircle(Brush.sweepGradient(stops+stops.first())) }
        drawCircle(Brush.radialGradient(listOf(Color.White.copy(alpha=.45f),Color.Transparent),Offset(.3f*d,.25f*d),d*.55f))
        if (smiling) drawArc(Color(0xff291f29),35f,110f,false,Offset(.33f*d,.48f*d),Size(.34f*d,.22f*d),
            style=Stroke(.045f*d,cap=StrokeCap.Round))
        for (i in listOf(-1,1)) {
            drawOval(Color(0x47FF7A8A), Offset((.42f+i*.26f)*d,.575f*d),Size(.16f*d,.09f*d))
            val h=if(blink) .024f else .20f
            drawRoundRect(Color(0xff291f29),Offset((.445f+i*.17f)*d,((if(thinking).39f else .46f)-h/2)*d),
                Size(d*.11f,d*h),CornerRadius(d*.06f))
        }
    }
}

@Composable fun Glyph(icon:String, color:Color=scheme.onSurface, dp:Int=21, bold:Boolean=false) {
    Canvas(Modifier.size(dp.dp)) {
        val w=if(bold) 2f else 1.65f
        val stroke=Stroke(w,cap=StrokeCap.Round,join=StrokeJoin.Round)
        fun line(x:Int,y:Int,a:Int,b:Int)=drawLine(color,Offset(x.toFloat(),y.toFloat()),Offset(a.toFloat(),b.toFloat()),w,StrokeCap.Round)
        fun rect(x:Int,y:Int,a:Int,b:Int,r:Float=2f)=drawRoundRect(color,Offset(x.toFloat(),y.toFloat()),Size(a.toFloat(),b.toFloat()),CornerRadius(r),style=stroke)
        scale(size.width/24f,Offset.Zero) {
            when(icon) {
                "Heart" -> drawPath(Path().apply {
                    moveTo(12f,22f)
                    cubicTo(8f,19f,1f,14f,1f,8f)
                    cubicTo(1f,1f,9f,0f,12f,5.5f)
                    cubicTo(15f,0f,23f,1f,23f,8f)
                    cubicTo(23f,14f,16f,19f,12f,22f)
                    close()
                },color)
                "Shield" -> {
                    drawPath(Path().apply {
                        moveTo(12f,2f);lineTo(21f,5f);lineTo(21f,11f)
                        quadraticTo(21f,18f,12f,22f);quadraticTo(3f,18f,3f,11f)
                        lineTo(3f,5f);close()
                    },color,style=stroke)
                    rect(9,10,6,5,1f)
                    drawArc(color,180f,180f,false,Offset(10f,6f),Size(4f,6f),style=stroke)
                }
                "Link" -> {
                    rotate(-42f,Offset(12f,12f)) { rect(1,8,13,8,4f);rect(10,8,13,8,4f);line(7,12,17,12) }
                }
                "Trash" -> {line(3,5,21,5);line(9,2,15,2);rect(5,5,14,16);line(10,9,10,17);line(14,9,14,17)}
                "Dice" -> {
                    rect(3,3,18,18,4f)
                    for(i in listOf(7,12,17)) drawCircle(color,1.5f,Offset(i.toFloat(),i.toFloat()))
                }
                "Down" -> {line(5,9,12,16);line(12,16,19,9)}
                "Background" -> {
                    drawCircle(color,4f,Offset(8f,8f),style=stroke)
                    drawCircle(color,3f,Offset(17f,8f),style=stroke)
                    drawPath(Path().apply {
                        moveTo(1f,21f);cubicTo(1f,12f,15f,12f,15f,21f);close()
                        moveTo(16f,14f);quadraticTo(23f,14f,23f,21f);lineTo(18f,21f)
                    },color,style=stroke)
                }
                "Pause" -> for(x in listOf(5,14)) drawRoundRect(color,Offset(x.toFloat(),3f),Size(5f,18f),CornerRadius(1f))
                "Run now" -> {
                    drawCircle(color,9f,Offset(12f,12f),style=androidx.compose.ui.graphics.drawscope.Stroke(1.6f))
                    drawPath(Path().apply { moveTo(10f,7.5f);lineTo(16f,12f);lineTo(10f,16.5f);close() },color)
                }
                "Resume" -> drawPath(Path().apply { moveTo(5f,2f);lineTo(21f,12f);lineTo(5f,22f);close() },color)
                "Bell" -> {
                    drawPath(Path().apply {
                        moveTo(2f,18f);lineTo(5f,14f);lineTo(5f,10f)
                        cubicTo(5f,0f,19f,0f,19f,10f);lineTo(19f,14f);lineTo(22f,18f);close()
                    },color)
                    drawCircle(color,2f,Offset(12f,20f))
                }
                "Branch" -> { line(12,21,12,12); line(12,12,4,4);line(12,12,20,4);line(4,4,4,9);line(4,4,9,4);line(20,4,15,4);line(20,4,20,9) }
                "Wand" -> {
                    rotate(45f,Offset(12f,12f)) { rect(10,5,4,20,1f);line(10,10,14,10) }
                    line(5,3,5,9);line(2,6,8,6);line(18,14,18,20);line(15,17,21,17)
                    line(20,1,20,5);line(18,3,22,3)
                }
                "Sparkle" -> { line(10,4,10,21);line(2,13,18,13);line(17,2,17,8);line(14,5,20,5);drawCircle(color,3f,Offset(10f,13f)) }
                "Forward" -> { line(9,5,16,12); line(16,12,9,19) }
                "Close" -> { line(5,5,19,19);line(19,5,5,19) }
                "Search" -> { drawCircle(color,7f,Offset(10f,10f),style=stroke);line(15,15,21,21) }
                "QR" -> {rect(2,2,7,7,1f);rect(15,2,7,7,1f);rect(2,15,7,7,1f)
                    line(14,14,18,14);line(14,14,14,18);line(18,18,22,18);line(22,18,22,22);line(14,22,17,22)}
                "Mail" -> {rect(2,5,20,14);line(2,6,12,13);line(12,13,22,6)}
                "Files" -> {rect(5,2,14,20);line(8,9,16,9);line(8,13,16,13);line(8,17,13,17)}
                "Schedules" -> for (y in listOf(5,12,19)) {drawCircle(color,1.7f,Offset(4f,y.toFloat()));line(10,y,22,y)}
                "Approvals" -> {line(3,5,12,2);line(12,2,21,5);line(3,5,4,15);line(21,5,20,15)
                    line(4,15,12,22);line(20,15,12,22);line(8,12,11,15);line(11,15,16,8)}
                "Browser" -> {rect(2,3,20,14);line(12,17,12,21);line(8,21,16,21)}
                "Identity" -> {for(i in 0..2) drawArc(color,155f,220f,false,Offset(2f+3*i,2f+3*i),Size(20f-6*i,20f-6*i),style=stroke)
                    line(12,12,10,20);line(16,12,14,22);line(19,13,18,19);line(8,12,6,18)}
                "Clock" -> {drawArc(color,180f,320f,false,Offset(3f,3f),Size(18f,18f),style=stroke)
                    line(12,7,12,12);line(12,12,16,16);line(1,10,3,13);line(3,13,6,10)}
                "Mac" -> {rect(3,5,18,13);line(1,19,23,19)}
                "Devices" -> {rect(6,2,12,20,2.5f);line(10,4,14,4);line(10,20,14,20)}
                "KrewBot" -> for((x,y,r) in listOf(Triple(14f,14f,9f),Triple(5f,7f,4f),Triple(10f,3f,2f))) {
                    drawPath(Path().apply {
                        moveTo(x-r,y);quadraticTo(x,y,x,y-r);quadraticTo(x,y,x+r,y)
                        quadraticTo(x,y,x,y+r);quadraticTo(x,y,x-r,y)
                    },color)
                }
                "Usage" -> {rect(1,13,5,9);rect(9,9,5,13);rect(17,4,5,18)}
                "Advanced" -> for((x,y) in listOf(14 to 5,7 to 12,17 to 19)) {
                    line(2,y,x-3,y);line(x+3,y,22,y);drawCircle(color,2.5f,Offset(x.toFloat(),y.toFloat()),style=stroke)
                }
                "Account" -> {drawCircle(color,10f,Offset(12f,12f),style=stroke);drawCircle(color,4f,Offset(12f,10f))
                    drawArc(color,180f,180f,true,Offset(5f,16f),Size(14f,10f))}
                "Privacy & Security" -> {
                    drawPath(Path().apply {moveTo(12f,2f);lineTo(21f,6f);lineTo(21f,13f);quadraticTo(21f,18f,12f,22f)
                        quadraticTo(3f,18f,3f,13f);lineTo(3f,6f);close()},color,style=stroke)
                    rect(9,11,6,5,1f);drawArc(color,180f,180f,false,Offset(10f,7f),Size(4f,6f),style=stroke)
                }
                "Model" -> {rect(4,4,16,16);rect(8,8,8,8,1f)
                    repeat(4) { rotate(it*90f,Offset(12f,12f)) { for(x in 6..18 step 4) line(x,2,x,4) } }}
                "Connections" -> drawPath(Path().apply {
                    moveTo(2f,3f);lineTo(15f,3f);lineTo(15f,9f);cubicTo(24f,4f,24f,19f,15f,14f)
                    lineTo(15f,21f);lineTo(2f,21f);lineTo(2f,14f);cubicTo(11f,19f,11f,4f,2f,9f);close()
                },color,style=stroke)
                "Alpha features" -> {line(8,2,16,2);line(9,2,9,10);line(15,2,15,10);line(9,10,3,21)
                    line(15,10,21,21);line(3,21,21,21);line(7,15,17,15)}
                "Muted" -> {line(2,2,22,22);line(4,17,16,17);line(4,17,6,9);line(10,21,14,21)
                    drawArc(color,240f,120f,false,Offset(6f,3f),Size(12f,12f),style=stroke);line(18,9,19,14)}
                "Create space" -> {rect(3,3,18,18,3f);line(7,12,17,12);line(12,7,12,17)}
                "Sidebar" -> {rect(2,4,20,16,3f);line(9,4,9,20)}
                "Switch" -> repeat(2) { rotate(it*180f,Offset(12f,12f)) {
                    drawArc(color,195f,145f,false,Offset(3f,3f),Size(18f,18f),style=stroke)
                    line(21,4,21,9);line(21,9,16,9)
                } }
                "Menu" -> for(y in listOf(7,12,17)) line(2,y,22,y)
                "Chat" -> drawPath(Path().apply {
                    moveTo(6f,4f);lineTo(18f,4f);quadraticTo(22f,4f,22f,8f);lineTo(22f,15f);quadraticTo(22f,18f,18f,18f)
                    lineTo(11f,18f);lineTo(6f,22f);lineTo(6f,18f);quadraticTo(2f,18f,2f,15f);lineTo(2f,8f);quadraticTo(2f,4f,6f,4f)
                },color,style=stroke)
                "Feed" -> { rect(3,8,18,14);line(5,5,19,5);line(8,2,16,2);line(12,12,12,18);line(9,15,15,15) }
                "To-do" -> for(y in listOf(5,12,19)){drawCircle(color,2.1f,Offset(4f,y.toFloat()),style=stroke);line(10,y,22,y)}
                "Library" -> {rect(2,4,4,17,1f);rect(8,2,4,19,1f);line(2,9,6,9);rotate(-13f,Offset(18f,12f)){rect(16,4,4,17,1f)}}
                "Ideas" -> {drawCircle(color,7f,Offset(12f,9f),style=stroke);line(9,19,15,19);line(10,22,14,22)}
                "Settings" -> {
                    drawCircle(color,7.5f,Offset(12f,12f),style=stroke)
                    drawCircle(color,3f,Offset(12f,12f),style=stroke)
                    repeat(8) { rotate(it*45f,Offset(12f,12f)) { line(12,2,12,4) } }
                }
                "New chat" -> {rect(3,5,16,16,4f);line(10,14,21,3);line(9,15,12,14)}
                "Attach" -> {line(2,12,22,12);line(12,2,12,22)}
                "Send" -> {line(12,21,12,3);line(4,11,12,3);line(12,3,20,11)}
                "End voice" -> {
                    drawArc(color,207f,126f,false,Offset(1f,8f),Size(22f,24f),style=stroke)
                    line(3,14,6,15);line(6,15,7,10);line(21,14,18,15);line(18,15,17,10)
                }
                "Sort" -> {
                    line(7,4,7,20);line(2,9,7,4);line(7,4,12,9)
                    line(17,4,17,20);line(12,15,17,20);line(17,20,22,15)
                }
                "Waveform" -> for ((i, h) in listOf(3, 7, 10, 5, 8, 3).withIndex()) {
                    line(2 + 4 * i, 12 - h, 2 + 4 * i, 12 + h)
                }
                "Tag" -> {
                    drawPath(Path().apply {
                        moveTo(3f,3f);lineTo(12f,3f);lineTo(22f,13f);lineTo(13f,22f);lineTo(3f,12f);close()
                    }, color, style=stroke)
                    drawCircle(color,1.7f,Offset(8f,8f))
                }
                "Folder" -> drawPath(Path().apply {
                    moveTo(1f,6f);quadraticTo(1f,4f,3f,4f);lineTo(9f,4f);lineTo(12f,7f)
                    lineTo(21f,7f);quadraticTo(23f,7f,23f,9f);lineTo(23f,18f)
                    quadraticTo(23f,20f,21f,20f);lineTo(3f,20f);quadraticTo(1f,20f,1f,18f);close()
                },color)
                "Dictate" -> {rect(8,1,8,14,4f);drawArc(color,0f,180f,false,Offset(4f,5f),Size(16f,14f),style=stroke);line(12,19,12,23);line(9,23,15,23)}
                "Back" -> {line(15,4,7,12);line(7,12,15,20)}
                "Done" -> {line(4,13,10,19);line(10,19,21,5)}
                "Calendar" -> {rect(2,4,20,17);line(2,9,22,9);line(7,2,7,6);line(17,2,17,6)}
                "Gmail" -> {rect(2,5,20,14);line(2,5,12,13);line(12,13,22,5)}
                "Web" -> {drawCircle(color,10f,Offset(12f,12f),style=stroke);line(2,12,22,12);drawOval(color,Offset(8f,2f),Size(8f,20f),style=stroke)}
                "Today" -> {
                    drawCircle(color,5f,Offset(12f,12f),style=stroke)
                    repeat(8) { rotate(it*45f,Offset(12f,12f)) { line(12,1,12,4) } }
                }
                "No date" -> {
                    line(2,12,6,5);line(6,5,18,5);line(18,5,22,12)
                    line(2,12,2,20);line(2,20,22,20);line(22,20,22,12)
                    line(2,12,8,12);line(8,12,10,15);line(10,15,14,15);line(14,15,16,12);line(16,12,22,12)
                }
                "Approval" -> {
                    drawRoundRect(color,Offset(3f,9f),Size(15f,14f),CornerRadius(7f))
                    for ((i,y) in listOf(6,3,1,3).withIndex()) {
                        val x=3f+4f*i
                        drawRoundRect(color,Offset(x,y.toFloat()),Size(3.2f,14f-y),CornerRadius(1.6f))
                    }
                    drawLine(color,Offset(16f,17f),Offset(21f,10f),4f,StrokeCap.Round)
                }
                "Urgent" -> drawPath(Path().apply {
                    moveTo(11f,1f);cubicTo(12f,9f,3f,9f,5f,17f)
                    cubicTo(8f,26f,23f,22f,19f,11f);lineTo(17f,13f);quadraticTo(18f,6f,11f,1f)
                },color)
                "Stop" -> drawRoundRect(color,Offset(5f,5f),Size(14f,14f),CornerRadius(3f))
                else -> for(x in listOf(5,12,19)) drawCircle(color,1.9f,Offset(x.toFloat(),12f))
            }
        }
    }
}

@Composable fun IconAction(icon:String, label:String=icon, round:Boolean=false, enabled:Boolean=true, action:()->Unit) {
    Box(Modifier.size(44.dp).then(if(round) Modifier.shadow(8.dp,CircleShape).background(scheme.surface,CircleShape) else Modifier)
        .clip(CircleShape).clickable(enabled=enabled,onClick=action).semantics { contentDescription=label },contentAlignment=Alignment.Center) {
        Glyph(icon,if(!enabled) scheme.onSurfaceVariant else if(round) scheme.primary else scheme.onSurface)
    }
}

@Composable fun BadgeNumber(count:Int,modifier:Modifier=Modifier) {
    if(count>0) Text(count.toString(),modifier.background(scheme.tertiary,capsule).padding(horizontal=5.dp,vertical=1.dp),
        color=Color.White,fontSize=10.sp,lineHeight=12.sp,fontWeight=FontWeight.Bold)
}

@Composable fun PhoneHeader(name:String,palette:String,waiting:Int,thinking:Boolean,menu:()->Unit,panel:()->Unit) {
    Box(Modifier.fillMaxWidth().height(56.dp),contentAlignment=Alignment.Center) {
        Box(Modifier.align(Alignment.CenterStart)) { IconAction("Menu",round=true,action=menu) }
        Column(Modifier.testTag("assistant").clickable(onClick=panel),horizontalAlignment=Alignment.CenterHorizontally,
            verticalArrangement=Arrangement.spacedBy((-6).dp)) {
            Box {
                Box(Modifier.shadow(4.dp,CircleShape).background(scheme.surface,CircleShape).padding(2.dp)) { MuseFace(palette,thinking=thinking) }
                BadgeNumber(waiting,Modifier.align(Alignment.TopEnd).offset(7.dp,(-2).dp))
            }
            Text(name,Modifier.widthIn(max=190.dp).shadow(3.dp,capsule).background(scheme.surface,capsule).padding(horizontal=8.dp,vertical=2.dp),
                style=MaterialTheme.typography.labelSmall,maxLines=1,overflow=TextOverflow.Ellipsis)
        }
    }
}

@Composable fun PhoneTabs(page:Page,counts:Map<Page,Int>,select:(Page)->Unit) {
    Row(Modifier.fillMaxWidth().padding(top=6.dp,bottom=9.dp).raised(capsule,scheme.surfaceContainerHighest.copy(alpha=.8f)).padding(6.dp),
        horizontalArrangement=Arrangement.spacedBy(4.dp)) {
        for(target in listOf(Page.Thread, Page.Feed, Page.Ideas, Page.Tasks, Page.Library)) {
            val label=if(target==Page.Thread) "Chat" else target.label
            val active=target==page || (target==Page.Thread && page==Page.Chats)
            Box(Modifier.weight(1f).height(46.dp).clip(capsule).background(if(active) scheme.primaryContainer else Color.Transparent)
                .clickable { select(target) }.semantics { contentDescription=label; selected=active },contentAlignment=Alignment.Center) {
                Glyph(label,if(active) scheme.onSurface else scheme.onSurfaceVariant,23,bold=active)
                BadgeNumber(counts[target]?:0,Modifier.align(Alignment.TopEnd).offset((-5).dp,1.dp))
            }
        }
    }
}

@Composable fun Composer(value:String, enabled:Boolean, attached:Boolean, listening:Boolean, change:(String)->Unit,
                         attach:()->Unit, dictate:()->Unit, send:()->Unit) {
    Row(Modifier.fillMaxWidth().raised(RoundedCornerShape(22.dp)),verticalAlignment=Alignment.CenterVertically) {
        IconAction(if(attached)"Done" else "Attach",if(attached)"Remove file" else "Attach") { if(enabled) attach() }
        BasicTextField(value, change, Modifier.weight(1f).padding(vertical=9.dp).semantics { contentDescription="Message" },
            enabled=enabled,textStyle=MaterialTheme.typography.bodyLarge.copy(color=scheme.onSurface),maxLines=4,
            cursorBrush=SolidColor(scheme.primary),decorationBox={ field ->
                Box { if(value.isEmpty()) Text("Message",color=scheme.onSurface.copy(alpha=.32f)); field() }
            })
        if (listening) IconAction("Stop") { dictate() }
        else if (value.isNotBlank() || attached) IconAction("Send") { if(enabled) send() }
        else IconAction("Dictate") { if(enabled) dictate() }
    }
}

@Composable fun ChipAction(label:String, icon:String, action:()->Unit) {
    Row(Modifier.clip(capsule).background(scheme.primaryContainer).clickable(onClick=action).padding(10.dp,6.dp),
        horizontalArrangement=Arrangement.spacedBy(6.dp),verticalAlignment=Alignment.CenterVertically) {
        Glyph(icon,scheme.primary,14)
        Text(label,style=MaterialTheme.typography.labelMedium,color=scheme.primary)
    }
}

fun groupForTask(item:org.json.JSONObject):String {
    if(item.optString("state")=="done") return if(android.text.format.DateUtils.isToday(item.optLong("closedAt"))) "Closed today" else "Closed"
    val date=runCatching { java.time.LocalDate.parse(item.optString("dueDate")) }.getOrNull() ?: return "No date"
    val today=java.time.LocalDate.now()
    return when {
        date<today -> "Overdue"
        date==today -> "Today"
        date<today.plusDays(7) -> "This week"
        else -> "Later"
    }
}

@Composable fun TaskRow(row:org.json.JSONObject, details:()->Unit, snooze:()->Unit, tick:(Boolean)->Unit) {
    val done=row.optString("state")=="done"
    Row(horizontalArrangement=Arrangement.spacedBy(12.dp)) {
        Box(Modifier.padding(top=2.dp).size(22.dp).border(1.5.dp,scheme.primary.copy(alpha=.52f),CircleShape)
            .clickable { tick(!done) }.semantics { contentDescription=if(done)"Reopen" else "Mark done" },contentAlignment=Alignment.Center) {
            if(done) Glyph("Done",scheme.primary,16)
        }
        Column(Modifier.fillMaxWidth().combinedClickable(onClick=details,onLongClick=snooze),verticalArrangement=Arrangement.spacedBy(3.dp)) {
            Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(8.dp)) {
                Text(row.getString("title"),style=MaterialTheme.typography.titleMedium,modifier=Modifier.weight(1f,fill=false))
                if(row.optBoolean("urgent")) Row(
                    Modifier.background(scheme.tertiary.copy(alpha=.13f),capsule).padding(9.dp,3.dp),
                    verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(4.dp)
                ) {
                    Glyph("Urgent",scheme.tertiary,13)
                    Text("Urgent",color=scheme.tertiary,style=MaterialTheme.typography.labelMedium)
                }
            }
            Text(row.optString("status"),color=scheme.onSurfaceVariant)
            if(row.has("dueDate")) Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(6.dp)) {
                Glyph("Calendar",scheme.onSurfaceVariant,13)
                val date=runCatching { java.time.LocalDate.parse(row.getString("dueDate")) }.getOrNull()
                Text(if(date==java.time.LocalDate.now()) "Today" else date?.format(java.time.format.DateTimeFormatter.ofPattern("EEE, MMM d")).orEmpty(),
                    style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
            }
            if(row.optLong("snoozedUntil")>System.currentTimeMillis()) Text("Snoozed until "+java.util.Date(row.getLong("snoozedUntil")))
        }
    }
}

fun librarySection(item:org.json.JSONObject):String {
    val mime=item.optString("mime")
    val ext=item.optString("name").substringAfterLast('.', "").lowercase()
    return when {
        mime.startsWith("video/") || mime.startsWith("image/") || item.optString("kind")=="image" -> "Media"
        mime=="text/uri-list" || ext in listOf("webloc","url","website") -> "Links"
        else -> "Files"
    }
}

@Composable fun LibraryRow(title:String, detail:String, pinned:Boolean, space:Boolean, open:()->Unit,
                           menu:@Composable (()->Unit)->Unit) {
    var expanded by remember(title) { mutableStateOf(false) }
    val colors=listOf(scheme.tertiary, Color(0xff4F8A6B), Color(0xffF5B562), scheme.primary,Color(0xff5C8CCC),Color(0xff8C73BF))
    val fill=if(space) colors[title.codePoints().sum().mod(colors.size)] else scheme.primaryContainer.copy(alpha=.6f)
    Row(Modifier.fillMaxWidth().clickable(onClick=open).padding(horizontal=8.dp,vertical=7.dp),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(12.dp)) {
        Box(Modifier.size(36.dp).background(fill,RoundedCornerShape(9.dp)),contentAlignment=Alignment.Center) {
            if(space) Text(title.take(1).uppercase(),fontWeight=FontWeight.SemiBold,color=Color.White)
            else Text(title.substringAfterLast('.', "").uppercase().take(4),fontWeight=FontWeight.Bold,color=scheme.onSurfaceVariant,fontSize=10.sp)
        }
        Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(2.dp)) {
            Text(title,style=MaterialTheme.typography.bodyLarge,fontWeight=FontWeight.Medium,maxLines=1,overflow=TextOverflow.Ellipsis)
            Text(detail,style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
        }
        if(pinned) Text("⌖",Modifier.semantics { contentDescription="Pinned" },color=scheme.onSurfaceVariant)
        Box {
            Box(Modifier.rotate(90f)) { IconAction("More","Options for $title") { expanded=true } }
            DropdownMenu(expanded=expanded,onDismissRequest={expanded=false}) { menu { expanded=false } }
        }
    }
}

@Composable fun PasscodePad(busy:Boolean,problem:String,hosted:Boolean,verify:(String)->Unit) {
    var code by remember { mutableStateOf("") }
    var forgot by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(28.dp),
        horizontalAlignment=Alignment.CenterHorizontally,verticalArrangement=Arrangement.spacedBy(18.dp,Alignment.CenterVertically)) {
        Box {
            MuseFace(sizeDp=56,thinking=problem.isNotEmpty())
            Box(Modifier.align(Alignment.BottomEnd).offset(4.dp,4.dp).size(22.dp).background(scheme.primary,CircleShape)
                .border(2.dp,scheme.background,CircleShape),contentAlignment=Alignment.Center) {
                val ink=scheme.onPrimary
                Canvas(Modifier.size(10.dp)) {
                    drawRoundRect(ink,Offset(size.width*.1f,size.height*.4f),Size(size.width*.8f,size.height*.6f),CornerRadius(3f))
                    drawArc(ink,180f,180f,false,Offset(size.width*.25f,0f),Size(size.width*.5f,size.height*.85f),style=Stroke(1.3.dp.toPx()))
                }
            }
        }
        Text("Enter your KrewBot passcode",style=MaterialTheme.typography.titleMedium,modifier=Modifier.semantics { contentDescription="Passcode" })
        Row(Modifier.padding(vertical=6.dp).alpha(if(busy).4f else 1f).semantics { contentDescription="${code.length} of 4 digits" },
            horizontalArrangement=Arrangement.spacedBy(16.dp)) {
            repeat(4) { i ->
                val entered=i<code.length
                val fill=if(entered) Brush.linearGradient(listOf(scheme.tertiary,scheme.primary)) else SolidColor(scheme.outlineVariant)
                Box(Modifier.size(14.dp).scale(if(entered)1.15f else 1f).background(fill,CircleShape))
            }
        }
        if(problem.isNotEmpty()) Text(problem,color=scheme.error)
        Column(verticalArrangement=Arrangement.spacedBy(12.dp)) {
            for(line in listOf("123","456","789"," 0⌫")) Row(horizontalArrangement=Arrangement.spacedBy(22.dp)) {
                for(key in line) if(key==' ') Spacer(Modifier.size(70.dp)) else Box(
                    Modifier.size(70.dp).clip(CircleShape).background(scheme.surface).border(1.dp,scheme.outlineVariant,CircleShape)
                        .clickable(enabled=!busy) {
                            if(key=='⌫') code=code.dropLast(1) else {
                                val next=code+key
                                if(next.length==4) { code="";verify(next) } else code=next
                            }
                        },contentAlignment=Alignment.Center) {
                    Text(key.toString(),fontSize=22.sp,fontWeight=FontWeight.Medium)
                }
            }
        }
        TextButton(onClick={forgot=true}) { Text("Forgot passcode?") }
    }
    if(forgot) AlertDialog(onDismissRequest={forgot=false},title={Text("Forgot your passcode?")},
        text={ Text(if(hosted) "Contact KrewBot support for help with your hosted assistant." else "On the computer running KrewBot, run krewbot passcode reset, then set a new passcode.") },
        confirmButton={ TextButton(onClick={forgot=false}) { Text("OK") } })
}

@Composable
fun DrawerButton(icon: String, action: () -> Unit) {
    Box(Modifier.size(44.dp).clip(CircleShape).background(scheme.surface)
        .border(1.dp,scheme.outlineVariant,CircleShape).clickable(onClick=action)
        .semantics { contentDescription=icon },contentAlignment=Alignment.Center) {
        Glyph(icon,dp=18)
    }
}

// PhoneDrawerColors sums Unicode scalars, including supplementary characters.
@Composable
private fun drawerColor(title: String): Color {
    val dark=scheme.background.luminance()<.5f
    return when(title.codePoints().asLongStream().sum()%6L) {
        0L -> scheme.tertiary
        1L -> if(dark) Color(0xff8cc7a6) else Color(0xff4f8a6b)
        2L -> if(dark) Color(0xfff6c27e) else Color(0xfff5b562)
        3L -> scheme.primary
        4L -> Color(0xff5c8ccc)
        else -> Color(0xff8c73bf)
    }
}

@Composable
fun DrawerChat(room: org.json.JSONObject, active: Boolean, action: () -> Unit) {
    val unread=room.optInt("unreadCount")
    val busy=room.optBoolean("busy")
    val context=androidx.compose.ui.platform.LocalContext.current
    val timestamp=room.optLong("lastActivityAt")
    val date=java.util.Date(timestamp)
    val label=when {
        timestamp<=0 -> ""
        android.text.format.DateUtils.isToday(timestamp) -> android.text.format.DateFormat.getTimeFormat(context).format(date)
        else -> {
            val pattern=if(System.currentTimeMillis()-timestamp < 7L*86400000) "EEE" else "MMMd"
            val locale=androidx.compose.ui.platform.LocalConfiguration.current.locales[0]
            java.text.SimpleDateFormat(android.text.format.DateFormat.getBestDateTimePattern(locale,pattern),locale).format(date)
        }
    }
    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp))
        .background(if(active) scheme.primaryContainer else Color.Transparent)
        .clickable(onClick=action).padding(12.dp,10.dp),horizontalArrangement=Arrangement.spacedBy(9.dp)) {
        Box(Modifier.width(22.dp).padding(top=2.dp),contentAlignment=Alignment.Center) {
            if(busy) MuseFace(sizeDp=18,thinking=true) else Glyph("Chat",scheme.primary,20)
        }
        Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(2.dp)) {
            Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(4.dp)) {
                Text(room.optString("title").ifBlank { "Untitled chat" },Modifier.weight(1f),style=MaterialTheme.typography.bodyLarge,
                    fontWeight=if(unread>0) FontWeight.SemiBold else FontWeight.Normal,maxLines=1,overflow=TextOverflow.Ellipsis)
                Text(label,color=scheme.onSurfaceVariant,fontSize=11.sp,maxLines=1)
            }
            Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(4.dp)) {
                Text(if(busy) "Thinking…" else room.optString("preview").ifBlank { " " },Modifier.weight(1f),
                    style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant,maxLines=1,overflow=TextOverflow.Ellipsis)
                if(unread>0) Box(Modifier.size(8.dp).background(scheme.tertiary,CircleShape).semantics { contentDescription="$unread unread" })
            }
        }
    }
}

@Composable fun DrawerHeading(label:String) {
    Text(label.uppercase(),Modifier.padding(start=12.dp,top=4.dp,bottom=4.dp),color=scheme.onSurfaceVariant,style=MaterialTheme.typography.labelMedium)
}

@Composable fun DrawerRow(label:String,icon:String?=null,active:Boolean=false,detail:String="",detailLines:Int=1,action:()->Unit) {
    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(if(active) scheme.primaryContainer else Color.Transparent)
        .clickable(onClick=action).heightIn(min=46.dp).padding(12.dp,10.dp),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(14.dp)) {
        if(icon!=null) Box(Modifier.width(24.dp),contentAlignment=Alignment.Center) { Glyph(icon,if(detail.isBlank()) scheme.onSurface else scheme.primary,20) }
        else Box(Modifier.size(24.dp).background(drawerColor(label),RoundedCornerShape(7.dp)),contentAlignment=Alignment.Center) {
            Text(remember(label) { val boundary=android.icu.text.BreakIterator.getCharacterInstance().apply { setText(label) }.next(); label.take(boundary.coerceAtLeast(0)).uppercase() },color=Color.White,style=MaterialTheme.typography.labelMedium)
        }
        Column(Modifier.weight(1f)) {
            Text(label,style=MaterialTheme.typography.bodyLarge,maxLines=1,overflow=TextOverflow.Ellipsis)
            if(detail.isNotBlank()) Text(detail,color=scheme.onSurfaceVariant,maxLines=detailLines,overflow=TextOverflow.Ellipsis,style=MaterialTheme.typography.bodySmall)
        }
    }
}

@Composable
fun ToolChip(label:String,status:String,indent:Boolean=false,expandable:Boolean=true,expanded:Boolean?=null,onClick:()->Unit) {
    val dark=scheme.background.luminance()<.5f
    Row(Modifier.padding(start=if(indent)14.dp else 0.dp)
        .background(scheme.primaryContainer.copy(alpha=.45f),capsule)
        .then(if (expandable) Modifier.clickable(onClick=onClick).semantics {
            if (expanded != null) stateDescription = if (expanded) "Expanded" else "Collapsed"
        } else Modifier).padding(10.dp,6.dp),
        horizontalArrangement=Arrangement.spacedBy(7.dp),verticalAlignment=Alignment.CenterVertically) {
        when(status) {
            "done" -> Text("✓",color=if(dark) Color(0xff8cc7a6) else Color(0xff4f8a6b))
            "running" -> CircularProgressIndicator(Modifier.size(15.dp),strokeWidth=2.dp)
            "awaiting_approval" -> Glyph("Approval",if(dark) Color(0xfff6c27e) else Color(0xfff5b562),16)
            "error" -> Text("⚠",color=scheme.error)
            "denied" -> Text("⊘",color=scheme.error)
        }
        Text(label, Modifier.weight(1f, fill=false), color=scheme.onSurfaceVariant, maxLines=1,
            overflow=TextOverflow.Ellipsis, style=MaterialTheme.typography.bodyMedium)
        if (expandable) Glyph(if (expanded == true) "Down" else "Forward", scheme.onSurface.copy(alpha=.35f), 13, true)
    }
}

// ChatView.timeLabel uses local calendar days and a 30-minute gap between groups.
internal fun messageTime(millis:Long):String {
    val date=java.time.Instant.ofEpochMilli(millis).atZone(java.time.ZoneId.systemDefault())
    val today=java.time.LocalDate.now(date.zone)
    val day=when(date.toLocalDate()) {
        today -> "Today"
        today.minusDays(1) -> "Yesterday"
        else -> date.format(java.time.format.DateTimeFormatter.ofPattern("EEEE, MMM d"))
    }
    val clock=date.format(java.time.format.DateTimeFormatter.ofLocalizedTime(java.time.format.FormatStyle.SHORT))
    return "$day $clock"
}
