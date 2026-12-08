import requests
import re
from kivy.app import App
from kivy.uix.boxlayout import BoxLayout
from kivy.uix.textinput import TextInput
from kivy.uix.button import Button
from kivy.uix.label import Label
from kivy.core.audio import SoundLoader

class LinkScannerApp(App):
    def build(self):
        self.layout = BoxLayout(orientation='vertical')
        
        self.url_input = TextInput(hint_text="أدخل الرابط هنا", multiline=False)
        self.scan_button = Button(text="فحص الرابط")
        self.result_label = Label(text="")
        
        self.scan_button.bind(on_press=self.scan_link)
        
        self.layout.add_widget(self.url_input)
        self.layout.add_widget(self.scan_button)
        self.layout.add_widget(self.result_label)
        
        return self.layout
    
    def scan_link(self, instance):
        url = self.url_input.text
        if self.is_phishing(url):
            self.result_label.text = "هذا الرابط مشبوه جداً!"
            self.play_alert_sound()
        else:
            self.result_label.text = "هذا الرابط آمن."
    
    def is_phishing(self, url):
هذه الدالة بسيطة جداً، يمكن تحسينها باستخدام قواعد أكثر تعقيداً أو استخدام خدمة فحص روابط خارجية
        return re.search(r'phish|fake|malware', url, re.IGNORECASE) is not None
    
    def play_alert_sound(self):
        sound = SoundLoader.load('alert.mp3')
        if sound:
            sound.play()

if __name__ == '__main__':
    LinkScannerApp().run()