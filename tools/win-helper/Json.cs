// A small JSON reader and writer for the helper's protocol, C# 5 (the compiler that ships with Windows).
// Reads objects, arrays, strings with every escape, numbers, true, false and null into Dictionary<string, object>,
// List<object>, string, long (a number without a fraction or exponent), double, bool and null. Writes the same
// shapes, plus string[] and any IEnumerable, as ASCII only (every character above 0x7E leaves as \uXXXX), so the
// bytes on stdout never depend on a code page.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace AimHelper
{
    /// <summary>The text is not the JSON the protocol allows.</summary>
    internal sealed class JsonFormatException : Exception
    {
        public JsonFormatException(string message) : base(message)
        {
        }
    }

    internal static class Json
    {
        /// <summary>Objects and arrays nest this deep at most, so a hostile line cannot overflow the stack.</summary>
        private const int MaxDepth = 32;

        public static object Parse(string text)
        {
            JsonReader reader = new JsonReader(text);
            object value = reader.ReadValue(0);
            reader.ExpectEnd();
            return value;
        }

        public static string Write(object value)
        {
            StringBuilder sb = new StringBuilder();
            WriteValue(sb, value, 0);
            return sb.ToString();
        }

        private static void WriteValue(StringBuilder sb, object value, int depth)
        {
            if (depth > MaxDepth)
            {
                throw new InvalidOperationException("the reply nests too deep");
            }
            if (value == null)
            {
                sb.Append("null");
                return;
            }
            string s = value as string;
            if (s != null)
            {
                WriteString(sb, s);
                return;
            }
            if (value is bool)
            {
                sb.Append((bool)value ? "true" : "false");
                return;
            }
            if (value is long || value is int || value is uint || value is short || value is ushort || value is byte)
            {
                sb.Append(Convert.ToInt64(value, CultureInfo.InvariantCulture).ToString(CultureInfo.InvariantCulture));
                return;
            }
            if (value is ulong)
            {
                sb.Append(((ulong)value).ToString(CultureInfo.InvariantCulture));
                return;
            }
            if (value is double || value is float)
            {
                double d = Convert.ToDouble(value, CultureInfo.InvariantCulture);
                if (double.IsNaN(d) || double.IsInfinity(d))
                {
                    throw new InvalidOperationException("a reply cannot hold NaN or infinity");
                }
                sb.Append(d.ToString("R", CultureInfo.InvariantCulture));
                return;
            }
            IDictionary<string, object> map = value as IDictionary<string, object>;
            if (map != null)
            {
                sb.Append('{');
                bool first = true;
                foreach (KeyValuePair<string, object> pair in map)
                {
                    if (!first)
                    {
                        sb.Append(',');
                    }
                    first = false;
                    WriteString(sb, pair.Key);
                    sb.Append(':');
                    WriteValue(sb, pair.Value, depth + 1);
                }
                sb.Append('}');
                return;
            }
            IEnumerable list = value as IEnumerable;
            if (list != null)
            {
                sb.Append('[');
                bool first = true;
                foreach (object item in list)
                {
                    if (!first)
                    {
                        sb.Append(',');
                    }
                    first = false;
                    WriteValue(sb, item, depth + 1);
                }
                sb.Append(']');
                return;
            }
            throw new InvalidOperationException("cannot write a " + value.GetType().Name);
        }

        private static void WriteString(StringBuilder sb, string s)
        {
            sb.Append('"');
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"':
                        sb.Append("\\\"");
                        break;
                    case '\\':
                        sb.Append("\\\\");
                        break;
                    case '\n':
                        sb.Append("\\n");
                        break;
                    case '\r':
                        sb.Append("\\r");
                        break;
                    case '\t':
                        sb.Append("\\t");
                        break;
                    default:
                        if (c < 0x20 || c > 0x7E)
                        {
                            sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                        }
                        else
                        {
                            sb.Append(c);
                        }
                        break;
                }
            }
            sb.Append('"');
        }

        private sealed class JsonReader
        {
            private readonly string text;
            private int pos;

            public JsonReader(string text)
            {
                this.text = text;
            }

            public void ExpectEnd()
            {
                SkipSpace();
                if (pos < text.Length)
                {
                    throw Error("unexpected text after the value");
                }
            }

            public object ReadValue(int depth)
            {
                SkipSpace();
                if (pos >= text.Length)
                {
                    throw Error("the line ends before a value");
                }
                char c = text[pos];
                if (c == '{')
                {
                    return ReadObject(depth);
                }
                if (c == '[')
                {
                    return ReadArray(depth);
                }
                if (c == '"')
                {
                    return ReadString();
                }
                if (c == 't')
                {
                    ReadWord("true");
                    return true;
                }
                if (c == 'f')
                {
                    ReadWord("false");
                    return false;
                }
                if (c == 'n')
                {
                    ReadWord("null");
                    return null;
                }
                if (c == '-' || (c >= '0' && c <= '9'))
                {
                    return ReadNumber();
                }
                throw Error("unexpected character '" + c + "'");
            }

            private Dictionary<string, object> ReadObject(int depth)
            {
                if (depth >= MaxDepth)
                {
                    throw Error("nested too deep");
                }
                pos++;
                Dictionary<string, object> map = new Dictionary<string, object>();
                SkipSpace();
                if (Peek() == '}')
                {
                    pos++;
                    return map;
                }
                while (true)
                {
                    SkipSpace();
                    if (Peek() != '"')
                    {
                        throw Error("an object key is a string");
                    }
                    string key = ReadString();
                    SkipSpace();
                    if (Peek() != ':')
                    {
                        throw Error("a ':' follows an object key");
                    }
                    pos++;
                    map[key] = ReadValue(depth + 1);
                    SkipSpace();
                    char c = Peek();
                    pos++;
                    if (c == '}')
                    {
                        return map;
                    }
                    if (c != ',')
                    {
                        throw Error("a ',' or '}' follows an object member");
                    }
                }
            }

            private List<object> ReadArray(int depth)
            {
                if (depth >= MaxDepth)
                {
                    throw Error("nested too deep");
                }
                pos++;
                List<object> list = new List<object>();
                SkipSpace();
                if (Peek() == ']')
                {
                    pos++;
                    return list;
                }
                while (true)
                {
                    list.Add(ReadValue(depth + 1));
                    SkipSpace();
                    char c = Peek();
                    pos++;
                    if (c == ']')
                    {
                        return list;
                    }
                    if (c != ',')
                    {
                        throw Error("a ',' or ']' follows an array item");
                    }
                }
            }

            private string ReadString()
            {
                pos++; // the opening quote
                StringBuilder sb = new StringBuilder();
                while (true)
                {
                    if (pos >= text.Length)
                    {
                        throw Error("a string is not closed");
                    }
                    char c = text[pos++];
                    if (c == '"')
                    {
                        return sb.ToString();
                    }
                    if (c < 0x20)
                    {
                        throw Error("a control character inside a string");
                    }
                    if (c != '\\')
                    {
                        sb.Append(c);
                        continue;
                    }
                    if (pos >= text.Length)
                    {
                        throw Error("a string is not closed");
                    }
                    char e = text[pos++];
                    switch (e)
                    {
                        case '"':
                        case '\\':
                        case '/':
                            sb.Append(e);
                            break;
                        case 'b':
                            sb.Append('\b');
                            break;
                        case 'f':
                            sb.Append('\f');
                            break;
                        case 'n':
                            sb.Append('\n');
                            break;
                        case 'r':
                            sb.Append('\r');
                            break;
                        case 't':
                            sb.Append('\t');
                            break;
                        case 'u':
                            sb.Append(ReadHex4());
                            break;
                        default:
                            throw Error("an unknown escape '\\" + e + "'");
                    }
                }
            }

            private char ReadHex4()
            {
                if (pos + 4 > text.Length)
                {
                    throw Error("a \\u escape needs four hex digits");
                }
                int value = 0;
                for (int i = 0; i < 4; i++)
                {
                    int digit = HexValue(text[pos + i]);
                    if (digit < 0)
                    {
                        throw Error("a \\u escape needs four hex digits");
                    }
                    value = (value * 16) + digit;
                }
                pos += 4;
                return (char)value;
            }

            private static int HexValue(char c)
            {
                if (c >= '0' && c <= '9')
                {
                    return c - '0';
                }
                if (c >= 'a' && c <= 'f')
                {
                    return c - 'a' + 10;
                }
                if (c >= 'A' && c <= 'F')
                {
                    return c - 'A' + 10;
                }
                return -1;
            }

            private object ReadNumber()
            {
                int start = pos;
                bool integer = true;
                if (Peek() == '-')
                {
                    pos++;
                }
                if (Peek() == '0')
                {
                    pos++;
                }
                else if (Peek() >= '1' && Peek() <= '9')
                {
                    SkipDigits();
                }
                else
                {
                    throw Error("a number needs a digit");
                }
                if (Peek() == '.')
                {
                    integer = false;
                    pos++;
                    if (!(Peek() >= '0' && Peek() <= '9'))
                    {
                        throw Error("a number needs a digit after the point");
                    }
                    SkipDigits();
                }
                if (Peek() == 'e' || Peek() == 'E')
                {
                    integer = false;
                    pos++;
                    if (Peek() == '+' || Peek() == '-')
                    {
                        pos++;
                    }
                    if (!(Peek() >= '0' && Peek() <= '9'))
                    {
                        throw Error("a number needs a digit in its exponent");
                    }
                    SkipDigits();
                }
                string token = text.Substring(start, pos - start);
                if (integer)
                {
                    long n;
                    if (!long.TryParse(token, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out n))
                    {
                        throw Error("the number " + token + " is out of range");
                    }
                    return n;
                }
                double d;
                if (!double.TryParse(token, NumberStyles.Float, CultureInfo.InvariantCulture, out d) || double.IsInfinity(d))
                {
                    throw Error("the number " + token + " is out of range");
                }
                return d;
            }

            private void SkipDigits()
            {
                while (Peek() >= '0' && Peek() <= '9')
                {
                    pos++;
                }
            }

            private void ReadWord(string word)
            {
                if (string.CompareOrdinal(text, pos, word, 0, word.Length) != 0)
                {
                    throw Error("unexpected text where '" + word + "' belongs");
                }
                pos += word.Length;
            }

            /// <summary>The current character, or NUL at the end of the text (which no valid position expects).</summary>
            private char Peek()
            {
                return pos < text.Length ? text[pos] : '\0';
            }

            private void SkipSpace()
            {
                while (pos < text.Length && (text[pos] == ' ' || text[pos] == '\t' || text[pos] == '\r' || text[pos] == '\n'))
                {
                    pos++;
                }
            }

            private JsonFormatException Error(string message)
            {
                return new JsonFormatException("not valid JSON at position " + pos + ": " + message);
            }
        }
    }
}
