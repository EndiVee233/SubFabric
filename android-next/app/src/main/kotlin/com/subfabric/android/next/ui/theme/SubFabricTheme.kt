package com.subfabric.android.next.ui.theme

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp

/** 与 HarmonyOS HomeTokens.ets 同源的双主题视觉令牌（seed #4C8DFF）。 */
@Immutable
data class SubFabricPalette(
    val isLight: Boolean,
    val base: Color,
    val glassFill: Color,
    val glassFillStrong: Color,
    val cardFill: Color,
    val cueCardFill: Color,
    val innerFill: Color,
    val panelFill: Color,
    val glassEdge: Color,
    val accentGlass: Color,
    val primary: Color,
    val onPrimary: Color,
    val tertiary: Color,
    val tertiaryGlass: Color,
    val text: Color,
    val textDim: Color,
    val textFaint: Color,
    val success: Color,
    val danger: Color,
    val dangerGlass: Color,
)

private val LightPalette = SubFabricPalette(
    isLight = true,
    base = Color(0xFFF2F5FA),
    glassFill = Color(0xCCFFFFFF),
    glassFillStrong = Color(0xF0FFFFFF),
    cardFill = Color(0xE6FFFFFF),
    cueCardFill = Color(0xFFFFFFFF),
    innerFill = Color(0x100A0E15),
    panelFill = Color(0xFFFFFFFF),
    glassEdge = Color(0x1F0A0E15),
    accentGlass = Color(0x1F2F6FE0),
    primary = Color(0xFF2F6FE0),
    onPrimary = Color(0xFFFFFFFF),
    tertiary = Color(0xFF6B5BD2),
    tertiaryGlass = Color(0x1F6B5BD2),
    text = Color(0xFF172033),
    textDim = Color(0xFF4E5C70),
    textFaint = Color(0xFF7C8797),
    success = Color(0xFF12805C),
    danger = Color(0xFFD14343),
    dangerGlass = Color(0x1FD14343),
)

private val DarkPalette = SubFabricPalette(
    isLight = false,
    base = Color(0xFF0A0E15),
    glassFill = Color(0x1FFFFFFF),
    glassFillStrong = Color(0x2EFFFFFF),
    cardFill = Color(0xFF131A24),
    cueCardFill = Color(0xFF101620),
    innerFill = Color(0x14FFFFFF),
    panelFill = Color(0xFF161D26),
    glassEdge = Color(0x2EFFFFFF),
    accentGlass = Color(0x2B7FAEFF),
    primary = Color(0xFF8FBAFF),
    onPrimary = Color(0xFF0A0E15),
    tertiary = Color(0xFFC9BDFF),
    tertiaryGlass = Color(0x2BC9BDFF),
    text = Color(0xFFF2F5FA),
    textDim = Color(0xFFA7B2C4),
    textFaint = Color(0xFF6F7A8C),
    success = Color(0xFF5FE0AE),
    danger = Color(0xFFFF8080),
    dangerGlass = Color(0x2BFF6B6B),
)

private val LocalSubFabricPalette = staticCompositionLocalOf { DarkPalette }

val LocalSfColors: SubFabricPalette
    @Composable get() = LocalSubFabricPalette.current

enum class ThemeMode(val label: String) {
    SYSTEM("跟随系统"),
    LIGHT("浅色"),
    DARK("深色"),
}

private fun toColorScheme(p: SubFabricPalette): ColorScheme = if (p.isLight) {
    lightColorScheme(
        primary = p.primary,
        onPrimary = p.onPrimary,
        primaryContainer = p.accentGlass,
        onPrimaryContainer = p.primary,
        secondary = p.tertiary,
        secondaryContainer = p.tertiaryGlass,
        background = p.base,
        onBackground = p.text,
        surface = p.cardFill,
        onSurface = p.text,
        surfaceVariant = p.innerFill,
        onSurfaceVariant = p.textDim,
        outline = p.glassEdge,
        error = p.danger,
        errorContainer = p.dangerGlass,
    )
} else {
    darkColorScheme(
        primary = p.primary,
        onPrimary = p.onPrimary,
        primaryContainer = p.accentGlass,
        onPrimaryContainer = p.primary,
        secondary = p.tertiary,
        secondaryContainer = p.tertiaryGlass,
        background = p.base,
        onBackground = p.text,
        surface = p.cardFill,
        onSurface = p.text,
        surfaceVariant = p.innerFill,
        onSurfaceVariant = p.textDim,
        outline = p.glassEdge,
        error = p.danger,
        errorContainer = p.dangerGlass,
    )
}

private val SubFabricShapes = Shapes(
    small = RoundedCornerShape(10.dp),
    medium = RoundedCornerShape(16.dp),
    large = RoundedCornerShape(22.dp),
)

@Composable
fun SubFabricTheme(
    mode: ThemeMode = ThemeMode.SYSTEM,
    content: @Composable () -> Unit,
) {
    val isDark = when (mode) {
        ThemeMode.SYSTEM -> isSystemInDarkTheme()
        ThemeMode.LIGHT -> false
        ThemeMode.DARK -> true
    }
    val palette = if (isDark) DarkPalette else LightPalette
    CompositionLocalProvider(LocalSubFabricPalette provides palette) {
        MaterialTheme(
            colorScheme = toColorScheme(palette),
            shapes = SubFabricShapes,
            content = content,
        )
    }
}

fun sfBorder(palette: SubFabricPalette, selected: Boolean = false): BorderStroke =
    BorderStroke(
        width = if (selected) 1.5.dp else 1.dp,
        color = if (selected) palette.primary else palette.glassEdge,
    )
