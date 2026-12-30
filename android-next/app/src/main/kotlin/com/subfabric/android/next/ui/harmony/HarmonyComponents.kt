package com.subfabric.android.next.ui.harmony

import android.os.Build
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.EaseInOutSine
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.Home
import androidx.compose.material.icons.rounded.Memory
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.blur
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.subfabric.android.next.R
import com.subfabric.android.next.state.AppTab
import com.subfabric.android.next.ui.theme.LocalSfColors
import kotlinx.coroutines.delay
import java.util.Calendar
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin

/** 与 HarmonyOS HomeBreakpoints.ets 一致的三档窗口断点变量。 */
enum class SfBp { SM, MD, LG }

@Immutable
data class HarmonyDims(
    val bp: SfBp,
    val twoPane: Boolean,
    val columns: Int,
    val pagePadH: Dp,
    val pagePadTop: Dp,
    val gap: Dp,
    val rowGap: Dp,
    val radiusCard: Dp,
    val radiusInner: Dp,
    val cardPad: Dp,
    val cardMinHeight: Dp,
    val flowerSize: Dp,
    val titleSp: TextUnit,
    val bigNumberSp: TextUnit,
    val bodySp: TextUnit,
    val labelSp: TextUnit,
    val miniSp: TextUnit,
    val heroBtnWidth: Dp,
    val btnHeight: Dp,
    val floatingBarWidth: Dp,
    val floatingBarHeight: Dp,
    val barBottomSpace: Dp,
) {
    companion object {
        fun of(bp: SfBp): HarmonyDims = when (bp) {
            SfBp.LG -> HarmonyDims(
                bp = bp, twoPane = true, columns = 4,
                pagePadH = 30.dp, pagePadTop = 24.dp,
                gap = 18.dp, rowGap = 20.dp,
                radiusCard = 28.dp, radiusInner = 20.dp,
                cardPad = 22.dp, cardMinHeight = 140.dp,
                flowerSize = 128.dp,
                titleSp = 22.sp, bigNumberSp = 40.sp, bodySp = 15.sp, labelSp = 13.sp, miniSp = 11.sp,
                heroBtnWidth = 138.dp, btnHeight = 46.dp,
                floatingBarWidth = 420.dp, floatingBarHeight = 60.dp, barBottomSpace = 96.dp,
            )
            SfBp.MD -> HarmonyDims(
                bp = bp, twoPane = true, columns = 3,
                pagePadH = 22.dp, pagePadTop = 18.dp,
                gap = 14.dp, rowGap = 16.dp,
                radiusCard = 24.dp, radiusInner = 18.dp,
                cardPad = 18.dp, cardMinHeight = 120.dp,
                flowerSize = 108.dp,
                titleSp = 20.sp, bigNumberSp = 32.sp, bodySp = 14.sp, labelSp = 12.sp, miniSp = 11.sp,
                heroBtnWidth = 122.dp, btnHeight = 42.dp,
                floatingBarWidth = 360.dp, floatingBarHeight = 58.dp, barBottomSpace = 90.dp,
            )
            SfBp.SM -> HarmonyDims(
                bp = bp, twoPane = false, columns = 2,
                pagePadH = 16.dp, pagePadTop = 12.dp,
                gap = 10.dp, rowGap = 12.dp,
                radiusCard = 22.dp, radiusInner = 16.dp,
                cardPad = 14.dp, cardMinHeight = 98.dp,
                flowerSize = 90.dp,
                titleSp = 17.sp, bigNumberSp = 26.sp, bodySp = 13.sp, labelSp = 11.sp, miniSp = 10.sp,
                heroBtnWidth = 112.dp, btnHeight = 38.dp,
                floatingBarWidth = 296.dp, floatingBarHeight = 56.dp, barBottomSpace = 86.dp,
            )
        }
    }
}

/** 与 HarmonyOS HomeTokens.ets 一致的问候语、日期与相对时间。 */
fun greetingOf(hour: Int): String = when {
    hour == 23 || hour == 0 -> "该睡啦"
    hour in 1..2 -> "晚安好梦"
    hour in 3..4 -> "凌晨好"
    hour in 5..7 -> "早上好"
    hour in 8..10 -> "上午好"
    hour in 11..12 -> "中午好"
    hour in 13..16 -> "下午好"
    hour in 17..18 -> "傍晚好"
    hour in 19..21 -> "晚上好"
    else -> "夜深了"
}

private val WEEKDAYS = arrayOf("星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六")

fun dateLabel(cal: Calendar): String =
    "${cal.get(Calendar.MONTH) + 1}月${cal.get(Calendar.DAY_OF_MONTH)}日 ${WEEKDAYS[cal.get(Calendar.DAY_OF_WEEK) - 1]}"

fun relativeLabel(tsMs: Long, nowMs: Long = System.currentTimeMillis()): String {
    if (tsMs <= 0L) return "尚未打开"
    val diff = (nowMs - tsMs).coerceAtLeast(0L)
    val minute = 60_000L
    return when {
        diff < minute -> "刚刚"
        diff < 60 * minute -> "${diff / minute} 分钟前"
        diff < 24 * 60 * minute -> "${diff / (60 * minute)} 小时前"
        else -> "${diff / (24 * 60 * minute)} 天前"
    }
}

/** HarmonyOS ImmersiveBackground.ets 同源三层流光沉浸背景。 */
@Composable
fun ImmersiveBackground(modifier: Modifier = Modifier) {
    val c = LocalSfColors
    val infinite = rememberInfiniteTransition(label = "aurora")
    val breathe by infinite.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 14000, easing = EaseInOutSine),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "breathe",
    )

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(c.base),
    ) {
        Image(
            painter = painterResource(id = R.drawable.home_glow),
            contentDescription = null,
            contentScale = ContentScale.Crop,
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer {
                    val s = 1.18f + breathe * 0.03f
                    scaleX = s
                    scaleY = s
                    translationX = breathe * 24f - 12f
                    translationY = breathe * -16f + 8f
                }
                .then(if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) Modifier.blur(42.dp) else Modifier)
                .alpha(if (c.isLight) 0.24f else 0.78f),
        )

        // 纵向柔和遮罩：保证深色通透、浅色柔和不刺眼
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(
                    Brush.verticalGradient(
                        0.0f to if (c.isLight) Color(0xE6F7FAFF) else Color(0xCC0A0E15),
                        0.38f to if (c.isLight) Color(0xB3F7FAFF) else Color(0x520A0E15),
                        0.64f to if (c.isLight) Color(0x52F7FAFF) else Color(0x1F0A0E15),
                        1.0f to if (c.isLight) Color(0xF2F2F5FA) else Color(0xE60A0E15),
                    ),
                ),
        )

        // 斜向主题光带
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(
                    Brush.linearGradient(
                        colors = listOf(
                            c.primary.copy(alpha = if (c.isLight) 0.14f else 0.26f),
                            c.tertiary.copy(alpha = if (c.isLight) 0.06f else 0.12f),
                            Color.Transparent,
                        ),
                        start = Offset(0f, 0f),
                        end = Offset(1100f, 1100f),
                    ),
                ),
        )
    }
}

enum class GlassTone { PLAIN, ACCENT, DANGER, SUCCESS }

/** HarmonyOS GlassCard.ets：半透明玻璃 + 1dp 高光描边 + 按下 0.97 弹簧反馈。 */
@Composable
fun GlassCard(
    modifier: Modifier = Modifier,
    radius: Dp = 24.dp,
    padding: Dp = 18.dp,
    minHeight: Dp = 0.dp,
    tone: GlassTone = GlassTone.PLAIN,
    selected: Boolean = false,
    onClick: (() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val c = LocalSfColors
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val scale by animateFloatAsState(
        targetValue = if (pressed && onClick != null) 0.97f else 1f,
        animationSpec = spring(dampingRatio = 0.72f, stiffness = Spring.StiffnessMediumLow),
        label = "glassScale",
    )
    val fill = when (tone) {
        GlassTone.ACCENT -> c.accentGlass
        GlassTone.DANGER -> c.dangerGlass
        GlassTone.SUCCESS -> c.successGlass
        GlassTone.PLAIN -> if (pressed && onClick != null) c.glassFillStrong else c.glassFill
    }
    val edge = when {
        tone == GlassTone.ACCENT || selected -> c.accentEdge
        tone == GlassTone.DANGER -> c.dangerEdge
        else -> c.glassEdge
    }
    val shape = RoundedCornerShape(radius)
    val sheen = Brush.verticalGradient(
        colors = listOf(
            Color.White.copy(alpha = if (c.isLight) 0.24f else 0.08f),
            Color.Transparent,
        ),
    )

    Column(
        modifier = modifier
            .scale(scale)
            .clip(shape)
            .background(fill)
            .background(sheen)
            .border(BorderStroke(1.dp, edge), shape)
            .then(
                if (onClick != null) {
                    Modifier.clickable(
                        interactionSource = interaction,
                        indication = null,
                        onClick = onClick,
                    )
                } else {
                    Modifier
                },
            )
            .heightIn(min = minHeight)
            .padding(padding),
        content = content,
    )
}

/** HarmonyOS GlowButton.ets：带主色外光晕和弹簧缩放的胶囊按钮。 */
@Composable
fun GlowButton(
    label: String,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    glyph: String = "",
    accent: Boolean = false,
    enabled: Boolean = true,
    height: Dp = 42.dp,
    fontSize: TextUnit = 14.sp,
    onClick: () -> Unit,
) {
    val c = LocalSfColors
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val scale by animateFloatAsState(
        targetValue = if (pressed && enabled) 0.96f else 1f,
        animationSpec = spring(dampingRatio = 0.7f, stiffness = Spring.StiffnessMedium),
        label = "glowScale",
    )
    val bg = if (accent) c.primary else c.glassFillStrong
    val fg = if (accent) c.onPrimary else c.text
    val shadowColor = if (accent) c.primaryGlow else c.buttonShadow

    Row(
        modifier = modifier
            .scale(scale)
            .alpha(if (enabled) 1f else 0.45f)
            .height(height)
            .then(
                if (accent) {
                    Modifier.shadow(
                        elevation = if (pressed) 5.dp else 12.dp,
                        shape = CircleShape,
                        ambientColor = shadowColor,
                        spotColor = shadowColor,
                        clip = false,
                    )
                } else {
                    Modifier
                },
            )
            .clip(CircleShape)
            .background(bg)
            .border(BorderStroke(1.dp, if (accent) Color.Transparent else c.glassEdge), CircleShape)
            .clickable(
                enabled = enabled,
                interactionSource = interaction,
                indication = null,
                onClick = onClick,
            )
            .padding(horizontal = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.Center,
    ) {
        if (icon != null) {
            Icon(icon, contentDescription = null, tint = if (accent) fg else c.primary, modifier = Modifier.size(16.dp))
            Spacer(Modifier.width(6.dp))
        } else if (glyph.isNotEmpty()) {
            Text(glyph, color = if (accent) fg else c.primary, fontSize = fontSize, fontWeight = FontWeight.Medium)
            Spacer(Modifier.width(6.dp))
        }
        Text(
            text = label,
            color = fg,
            fontSize = fontSize,
            fontWeight = if (accent) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/** 精简玻璃胶囊操作按钮（编辑页顶栏 / 列表工具栏）。 */
@Composable
fun GlassPillButton(
    label: String,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    primary: Boolean = false,
    danger: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val c = LocalSfColors
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val scale by animateFloatAsState(
        targetValue = if (pressed && enabled) 0.96f else 1f,
        animationSpec = spring(dampingRatio = 0.75f, stiffness = Spring.StiffnessMedium),
        label = "pillScale",
    )
    val bg = when {
        primary -> c.primary
        danger -> c.dangerGlass
        else -> c.glassFillStrong
    }
    val fg = when {
        primary -> c.onPrimary
        danger -> c.danger
        else -> c.text
    }
    val edge = when {
        primary -> Color.Transparent
        danger -> c.dangerEdge
        else -> c.glassEdge
    }

    Row(
        modifier = modifier
            .scale(scale)
            .alpha(if (enabled) 1f else 0.45f)
            .height(34.dp)
            .clip(CircleShape)
            .background(bg)
            .border(BorderStroke(1.dp, edge), CircleShape)
            .clickable(enabled = enabled, interactionSource = interaction, indication = null, onClick = onClick)
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.Center,
    ) {
        if (icon != null) {
            Icon(icon, contentDescription = null, tint = fg, modifier = Modifier.size(16.dp))
            if (label.isNotEmpty()) Spacer(Modifier.width(5.dp))
        }
        if (label.isNotEmpty()) {
            Text(label, color = fg, fontSize = 12.sp, fontWeight = if (primary) FontWeight.SemiBold else FontWeight.Medium, maxLines = 1)
        }
    }
}

/** HarmonyOS HeroSection.ets 同源 13 瓣花形实时时钟。 */
@Composable
fun FlowerClock(size: Dp, modifier: Modifier = Modifier) {
    val c = LocalSfColors
    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (true) {
            nowMs = System.currentTimeMillis()
            delay(1000L)
        }
    }
    val cal = remember(nowMs) { Calendar.getInstance().apply { timeInMillis = nowMs } }
    val hour = cal.get(Calendar.HOUR)
    val minute = cal.get(Calendar.MINUTE)
    val second = cal.get(Calendar.SECOND)

    Box(modifier = modifier.size(size), contentAlignment = Alignment.Center) {
        Canvas(modifier = Modifier.fillMaxSize()) {
            val s = this.size.minDimension
            val center = Offset(s / 2f, s / 2f)

            // 13 瓣花形：r = 48 × (1 + 0.042 cos(13θ + π/2))
            val path = Path()
            val steps = 144
            for (i in 0..steps) {
                val t = (i.toDouble() / steps) * PI * 2.0
                val r = 48.0 * (1.0 + 0.042 * cos(13.0 * t + PI / 2.0))
                val x = ((50.0 + r * cos(t)) / 100.0 * s).toFloat()
                val y = ((50.0 + r * sin(t)) / 100.0 * s).toFloat()
                if (i == 0) path.moveTo(x, y) else path.lineTo(x, y)
            }
            path.close()
            drawPath(path = path, color = c.primary)

            val handColor = c.base
            // 时针
            rotate(degrees = hour * 30f + minute * 0.5f, pivot = center) {
                drawLine(
                    color = handColor,
                    start = center,
                    end = Offset(center.x, center.y - s * 0.24f),
                    strokeWidth = s * 0.056f,
                    cap = StrokeCap.Round,
                )
            }
            // 分针
            rotate(degrees = minute * 6f, pivot = center) {
                drawLine(
                    color = handColor,
                    start = center,
                    end = Offset(center.x, center.y - s * 0.36f),
                    strokeWidth = s * 0.042f,
                    cap = StrokeCap.Round,
                )
            }
            // 秒点
            val secRad = second * 6.0 * PI / 180.0
            drawCircle(
                color = handColor,
                radius = s * 0.036f,
                center = Offset(
                    center.x + (sin(secRad) * s * 0.43f).toFloat(),
                    center.y - (cos(secRad) * s * 0.43f).toFloat(),
                ),
            )
        }
    }
}

/** HarmonyOS HdsTabs 浮动胶囊底栏（支持滚动自动收起/展开）。 */
@Composable
fun FloatingGlassTabBar(
    activeTab: AppTab,
    dims: HarmonyDims,
    hidden: Boolean,
    onSelect: (AppTab) -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = LocalSfColors
    val offsetY by animateDpAsState(
        targetValue = if (hidden) 110.dp else 0.dp,
        animationSpec = spring(dampingRatio = 0.85f, stiffness = Spring.StiffnessMediumLow),
        label = "barHide",
    )
    val alpha by animateFloatAsState(
        targetValue = if (hidden) 0f else 1f,
        animationSpec = tween(220),
        label = "barAlpha",
    )

    Row(
        modifier = modifier
            .graphicsLayer {
                translationY = offsetY.toPx()
                this.alpha = alpha
            }
            .width(dims.floatingBarWidth)
            .height(dims.floatingBarHeight)
            .shadow(
                elevation = 22.dp,
                shape = CircleShape,
                ambientColor = c.shadow,
                spotColor = c.shadow,
            )
            .clip(CircleShape)
            .background(if (c.isLight) Color(0xDDF7FAFF) else Color(0xD4161D26))
            .border(BorderStroke(1.dp, c.glassEdge), CircleShape)
            .padding(horizontal = 6.dp, vertical = 5.dp),
        horizontalArrangement = Arrangement.SpaceEvenly,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        AppTab.entries.forEach { tab ->
            val selected = tab == activeTab
            val pillColor by animateColorAsState(
                targetValue = if (selected) c.accentGlass else Color.Transparent,
                animationSpec = tween(200),
                label = "tabPill",
            )
            val tint by animateColorAsState(
                targetValue = if (selected) c.primary else c.textDim,
                animationSpec = tween(200),
                label = "tabTint",
            )
            val icon = when (tab) {
                AppTab.HOME -> Icons.Rounded.Home
                AppTab.PROJECTS -> Icons.Rounded.Folder
                AppTab.MODELS -> Icons.Rounded.Memory
                AppTab.SETTINGS -> Icons.Rounded.Settings
            }
            Column(
                modifier = Modifier
                    .weight(1f)
                    .height(dims.floatingBarHeight - 10.dp)
                    .clip(CircleShape)
                    .background(pillColor)
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = { onSelect(tab) },
                    ),
                verticalArrangement = Arrangement.Center,
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Icon(icon, contentDescription = tab.label, tint = tint, modifier = Modifier.size(20.dp))
                Spacer(Modifier.height(1.dp))
                Text(
                    tab.label,
                    color = tint,
                    fontSize = 10.sp,
                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                    maxLines = 1,
                )
            }
        }
    }
}

/** 玻璃态进度条：半透明主色底 + 实心主色发光填充（对齐 HarmonyOS ProcessingCard）。 */
@Composable
fun GlassProgressBar(
    progress: Float,
    label: String = "",
    modifier: Modifier = Modifier,
    height: Dp = 28.dp,
) {
    val c = LocalSfColors
    val clamped = progress.coerceIn(0f, 1f)
    val animated by animateFloatAsState(
        targetValue = clamped,
        animationSpec = tween(260),
        label = "glassProg",
    )
    Box(
        modifier = modifier
            .fillMaxWidth()
            .height(height)
            .clip(CircleShape)
            .background(c.accentGlass),
        contentAlignment = Alignment.CenterStart,
    ) {
        if (animated > 0.01f) {
            Box(
                modifier = Modifier
                    .fillMaxWidth(animated)
                    .height(height)
                    .shadow(8.dp, CircleShape, ambientColor = c.primaryGlow, spotColor = c.primaryGlow)
                    .clip(CircleShape)
                    .background(c.primary),
            )
        }
        if (label.isNotEmpty()) {
            Text(
                text = label,
                color = if (animated > 0.45f) c.onPrimary else c.text,
                fontSize = 11.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(horizontal = 12.dp),
            )
        }
    }
}

/** 统一玻璃外壳对话框容器。 */
@Composable
fun GlassDialogScrim(
    onDismiss: () -> Unit,
    content: @Composable BoxScope.() -> Unit,
) {
    val c = LocalSfColors
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(c.scrim)
            .clickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                onClick = onDismiss,
            ),
        contentAlignment = Alignment.Center,
        content = content,
    )
}
